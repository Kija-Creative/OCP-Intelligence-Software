import { z } from "zod";
import type { Database } from "@/lib/database/types";
import { getEnv } from "@/config/env";
import { decryptJson } from "@/lib/security/crypto";
import { ArketaStudioProvider, type ArketaConfig } from "./arketa-provider";
import type { StudioProvider } from "./types";

/**
 * Decides which studio source an organization syncs from, and refuses (with a visible
 * reason) whenever going live would not be explicitly authorised:
 *   - connection mode "mock"                -> skipped: demonstration mode, no external calls
 *   - LIVE_ARKETA_ENABLED not true          -> skipped: live reads need the explicit switch
 *   - credentials missing / unreadable      -> skipped with a clear reason
 */
export type StudioSource =
  | { ok: true; connectionId: string; provider: StudioProvider }
  | { ok: false; reason: string };

const configSchema = z.object({
  partnerId: z.string().min(1),
  apiKey: z.string().min(1),
  baseUrl: z.string().url().optional(),
  endpoints: z.record(z.string(), z.string()).optional(),
  perClass: z.record(z.string(), z.boolean()).optional(),
  mapping: z.record(z.string(), z.unknown()).optional(),
  pagination: z.object({ limitParam: z.string(), defaultLimit: z.number().int().positive(), cursorParam: z.string().optional(), nextCursorPath: z.string().optional() }).optional(),
  queryParams: z.record(z.string(), z.object({ from: z.string().optional(), to: z.string().optional(), since: z.string().optional() })).optional(),
});

type Override = (db: Database, organizationId: string) => Promise<StudioSource | null>;
let override: Override | null = null;
/** Test hook: inject a provider without touching connection rows. */
export function setStudioSourceOverride(fn: Override | null) {
  override = fn;
}

export async function resolveStudioSource(db: Database, organizationId: string): Promise<StudioSource> {
  if (override) {
    const o = await override(db, organizationId);
    if (o) return o;
  }
  const { rows } = await db.query<{ id: string; mode: "mock" | "live"; status: string; config_encrypted: string | null }>(
    "select id, mode, status, config_encrypted from integration_connections where organization_id = $1 and provider = 'arketa'", [organizationId]);
  const c = rows[0];
  if (!c) return { ok: false, reason: "No Arketa connection is configured for this organization." };
  if (c.status === "disabled") return { ok: false, reason: "The Arketa connection is disabled." };
  if (c.mode === "mock") return { ok: false, reason: "Demonstration mode: the Arketa connection is a mock, so no live sync runs." };

  const env = getEnv();
  if (!env.LIVE_ARKETA_ENABLED) return { ok: false, reason: "Live Arketa reads are switched off (LIVE_ARKETA_ENABLED is not true)." };

  let cfg: ArketaConfig | null = null;
  if (c.config_encrypted) {
    try {
      const parsed = configSchema.parse(decryptJson(c.config_encrypted));
      cfg = parsed as unknown as ArketaConfig;
    } catch {
      return { ok: false, reason: "The stored Arketa configuration could not be read (invalid or encrypted with a different key)." };
    }
  } else if (env.ARKETA_API_KEY && env.ARKETA_PARTNER_ID) {
    cfg = { apiKey: env.ARKETA_API_KEY, partnerId: env.ARKETA_PARTNER_ID, baseUrl: env.ARKETA_BASE_URL };
  }
  if (!cfg) return { ok: false, reason: "Arketa credentials (API key and partner ID) are not configured." };
  return { ok: true, connectionId: c.id, provider: new ArketaStudioProvider(cfg) };
}
