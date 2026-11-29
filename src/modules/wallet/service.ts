import { randomBytes } from "node:crypto";
import type { Database, Queryable } from "@/lib/database/types";
import { DEFAULT_BRANDING, mergeConfig, type OrgBranding } from "@/config/defaults";
import { safeEqual, sha256 } from "@/lib/security/crypto";
import { logger } from "@/lib/logging/logger";
import { getMemberCard } from "@/modules/loyalty/service";
import type { ApnsClient } from "./apns";
import { contentHash, passAuthToken, type PassContent } from "./pass-content";

/**
 * Wallet pass state + the PassKit web service (Apple's documented protocol): device registration,
 * "which passes changed" queries, pass retrieval with If-Modified-Since, and change-driven pushes.
 * Every function takes the database explicitly and runs as the trusted system context, so each
 * query is scoped by the pass row it authenticates (serial + HMAC token), never by caller input alone.
 */
export async function loadPassContent(q: Queryable, organizationId: string, memberId: string): Promise<PassContent | null> {
  const { rows } = await q.query<{ first_name: string; org_name: string; branding: unknown; program_terms: string | null }>(
    `select m.first_name, o.name as org_name, s.branding, (select p.terms from loyalty_programs p where p.organization_id = o.id and p.status = 'active') as program_terms
       from members m join organizations o on o.id = m.organization_id join organization_settings s on s.organization_id = o.id
      where m.id = $1 and m.organization_id = $2`, [memberId, organizationId]);
  const r = rows[0];
  if (!r) return null;
  const card = await getMemberCard(q, memberId);
  if (!card) return null;
  const b = mergeConfig(DEFAULT_BRANDING, r.branding) as OrgBranding;
  return {
    organizationName: b.name || r.org_name, shortName: b.shortName, backgroundHex: b.primaryColor, accentHex: b.accentColor,
    memberFirstName: r.first_name, accountCode: card.accountCode, lifetimeStamps: card.lifetimeStamps, cycleNumber: card.currentCycle,
    cycleStamps: card.currentCycleStamps, cycleLength: card.cycleLength, nextReward: card.nextReward, availableRewards: card.availableRewards.length,
    supportEmail: b.supportEmail, termsUrl: b.termsUrl, termsText: r.program_terms ?? "Stamps are earned for verified class attendance. See the studio for full terms.",
  };
}

export interface WalletPassRow {
  id: string;
  organization_id: string;
  member_id: string;
  platform: "apple" | "google";
  serial_number: string;
  status: "preview" | "active" | "voided";
  pass_version: number;
  last_content_hash: string | null;
  last_updated_at: Date;
}

/** Creates the member's pass record once (idempotent). Serial numbers are unguessable. */
export async function ensureWalletPass(
  db: Database, input: { organizationId: string; memberId: string; platform: "apple" | "google"; status?: "preview" | "active" },
): Promise<WalletPassRow> {
  const existing = await db.query<WalletPassRow>(
    "select * from wallet_passes where organization_id = $1 and member_id = $2 and platform = $3", [input.organizationId, input.memberId, input.platform]);
  if (existing.rows[0]) return existing.rows[0];
  const serial = randomBytes(18).toString("hex");
  const { rows } = await db.query<WalletPassRow>(
    `insert into wallet_passes (organization_id, member_id, platform, serial_number, auth_token_hash, status)
     values ($1,$2,$3,$4,$5,$6) on conflict (organization_id, member_id, platform) do update set status = wallet_passes.status returning *`,
    [input.organizationId, input.memberId, input.platform, serial, sha256(passAuthToken(serial)), input.status ?? "active"]);
  return rows[0];
}

// ---------------------------------------------------------------------------
// PassKit web service
// ---------------------------------------------------------------------------
export interface WsResult { status: number; body?: unknown; headers?: Record<string, string>; binary?: Buffer }

const bearerToken = (header: string | null | undefined) => {
  const m = /^ApplePass\s+(\S+)$/.exec(header ?? "");
  return m ? m[1] : null;
};

async function authenticate(db: Database, passTypeId: string, expectedPassTypeId: string, serial: string, authHeader: string | null): Promise<{ pass: WalletPassRow } | { fail: WsResult }> {
  // Wrong pass type or unknown serial => 404; bad token => 401 (as the protocol specifies).
  if (passTypeId !== expectedPassTypeId) return { fail: { status: 404 } };
  const { rows } = await db.query<WalletPassRow>("select * from wallet_passes where serial_number = $1 and platform = 'apple' and status = 'active'", [serial]);
  const pass = rows[0];
  if (!pass) return { fail: { status: 404 } };
  const token = bearerToken(authHeader);
  if (!token || !safeEqual(token, passAuthToken(serial))) return { fail: { status: 401 } };
  return { pass };
}

export async function registerDevice(db: Database, i: { deviceId: string; passTypeId: string; expectedPassTypeId: string; serial: string; authHeader: string | null; pushToken: unknown }): Promise<WsResult> {
  if (typeof i.pushToken !== "string" || !/^[0-9a-fA-F]{32,200}$/.test(i.pushToken) || !/^[\w-]{8,100}$/.test(i.deviceId)) return { status: 400 };
  const a = await authenticate(db, i.passTypeId, i.expectedPassTypeId, i.serial, i.authHeader);
  if ("fail" in a) return a.fail;
  const r = await db.query<{ inserted: boolean }>(
    `insert into wallet_devices (organization_id, pass_id, device_library_id, push_token) values ($1,$2,$3,$4)
     on conflict (pass_id, device_library_id) do update set push_token = excluded.push_token returning (xmax = 0) as inserted`,
    [a.pass.organization_id, a.pass.id, i.deviceId, i.pushToken]);
  return { status: r.rows[0].inserted ? 201 : 200 };
}

export async function unregisterDevice(db: Database, i: { deviceId: string; passTypeId: string; expectedPassTypeId: string; serial: string; authHeader: string | null }): Promise<WsResult> {
  const a = await authenticate(db, i.passTypeId, i.expectedPassTypeId, i.serial, i.authHeader);
  if ("fail" in a) return a.fail;
  await db.query("delete from wallet_devices where pass_id = $1 and device_library_id = $2", [a.pass.id, i.deviceId]);
  return { status: 200 };
}

/** Serial numbers of passes registered to this device that changed after `since` (an opaque epoch-ms tag we issued). */
export async function listUpdatedSerials(db: Database, i: { deviceId: string; passTypeId: string; expectedPassTypeId: string; since: string | null }): Promise<WsResult> {
  if (i.passTypeId !== i.expectedPassTypeId) return { status: 404 };
  const since = i.since && /^\d{1,15}$/.test(i.since) ? new Date(Number(i.since)) : new Date(0);
  const { rows } = await db.query<{ serial_number: string; last_updated_at: Date }>(
    `select p.serial_number, p.last_updated_at from wallet_devices d join wallet_passes p on p.id = d.pass_id
      -- millisecond resolution on BOTH sides: the tag we hand to devices is epoch milliseconds, while Postgres stores microseconds.
      -- Comparing raw values would report every pass as "changed" forever (found by running on real Postgres).
      where d.device_library_id = $1 and p.platform = 'apple' and p.status = 'active' and date_trunc('milliseconds', p.last_updated_at) > $2 order by p.last_updated_at`, [i.deviceId, since.toISOString()]);
  if (rows.length === 0) return { status: 204 };
  return { status: 200, body: { serialNumbers: rows.map((r) => r.serial_number), lastUpdated: String(Math.max(...rows.map((r) => r.last_updated_at.getTime()))) } };
}

export async function getPassFile(
  db: Database, i: { passTypeId: string; expectedPassTypeId: string; serial: string; authHeader: string | null; ifModifiedSince: string | null; build: (pass: WalletPassRow) => Promise<Buffer> },
): Promise<WsResult> {
  const a = await authenticate(db, i.passTypeId, i.expectedPassTypeId, i.serial, i.authHeader);
  if ("fail" in a) return a.fail;
  const since = i.ifModifiedSince ? Date.parse(i.ifModifiedSince) : NaN;
  // HTTP dates have 1-second resolution.
  if (!Number.isNaN(since) && Math.floor(a.pass.last_updated_at.getTime() / 1000) * 1000 <= since) return { status: 304 };
  const binary = await i.build(a.pass);
  return { status: 200, binary, headers: { "Content-Type": "application/vnd.apple.pkpass", "Last-Modified": a.pass.last_updated_at.toUTCString() } };
}

/**
 * Detects real content changes and notifies registered devices. A pass whose visible content did not
 * change is NOT touched (no version bump, no push). Devices that answer "gone" are unregistered.
 */
export async function notifyPassUpdates(
  db: Database, input: { organizationId: string; passTypeId: string; apns: ApnsClient; now?: Date },
): Promise<{ checked: number; changed: number; pushed: number; unregistered: number; mode: "mock" | "live" }> {
  const now = input.now ?? new Date();
  const passes = await db.query<WalletPassRow>("select * from wallet_passes where organization_id = $1 and platform = 'apple' and status = 'active'", [input.organizationId]);
  const out = { checked: passes.rowCount, changed: 0, pushed: 0, unregistered: 0, mode: input.apns.mode };
  for (const p of passes.rows) {
    const content = await loadPassContent(db, input.organizationId, p.member_id);
    if (!content) continue;
    const hash = contentHash(content);
    if (hash === p.last_content_hash) continue;
    await db.query("update wallet_passes set last_content_hash = $2, pass_version = pass_version + 1, last_updated_at = $3 where id = $1", [p.id, hash, now.toISOString()]);
    if (p.last_content_hash === null) continue; // first sighting: nothing for a device to refresh yet
    out.changed++;
    const devices = await db.query<{ id: string; push_token: string }>("select id, push_token from wallet_devices where pass_id = $1", [p.id]);
    for (const d of devices.rows) {
      try {
        const r = await input.apns.push(d.push_token, input.passTypeId);
        out.pushed++;
        if (r.gone) {
          await db.query("delete from wallet_devices where id = $1", [d.id]);
          out.unregistered++;
        }
      } catch (e) {
        logger.warn("wallet push failed", { pass: p.id, error: e instanceof Error ? e.message : "error" });
      }
    }
  }
  return out;
}
