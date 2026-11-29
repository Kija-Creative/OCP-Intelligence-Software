import type { Queryable } from "@/lib/database/types";

/**
 * Integration status board. Read-only and secret-free by construction:
 *   - environment variables are reported by NAME with a set / not-set boolean (flags: enabled / disabled),
 *     the value is never read into the result;
 *   - the connection table is read through its column grants only (the encrypted credential blob is
 *     never selected; only a boolean "credentials stored" is derived by the caller);
 *   - the EFFECTIVE mode is derived from what the running build can actually do, never from a
 *     database label alone, so a mock can never be displayed as live.
 */

export type ProviderId = "arketa" | "resend" | "twilio" | "apple_wallet" | "google_wallet" | "csv";
export type EffectiveMode = "mock" | "live" | "preview" | "manual";

export interface EnvPresence {
  name: string;
  kind: "secret" | "config" | "flag";
  /** The variable exists and is non-empty. */
  set: boolean;
  /** Flags only: parsed on/off (never the raw text). */
  enabled?: boolean;
}

export interface ConnectionRow {
  provider: string;
  mode: "mock" | "live";
  status: "connected" | "disabled" | "error" | "demo";
  last_health_at: Date | null;
  health: unknown;
}

export interface ProviderBoardEntry {
  provider: ProviderId;
  label: string;
  purpose: string;
  stored: { mode: "mock" | "live"; status: string; lastHealthAt: Date | null; note: string | null } | null;
  /** What this build would actually use right now. */
  effectiveMode: EffectiveMode;
  /** True when a live adapter is selected but has never run against the real service in this build. */
  liveUnverified: boolean;
  summary: string;
  env: EnvPresence[];
  credentialsStored: boolean;
  /** Plain-English list of what is still missing before this can go live. */
  requiredToGoLive: string[];
}

export interface BoardInput {
  rows: ConnectionRow[];
  /** provider -> an encrypted credential blob exists (boolean only). */
  credentialsStored: Partial<Record<string, boolean>>;
  env: Record<string, string | undefined>;
  /** Modes the running process actually resolved (resolveProviders / walletCapabilities). */
  runtime: { email: "mock" | "live"; sms: "mock" | "live"; appleWallet: "live" | "preview"; googleWallet: "live" | "preview" };
}

const TRUTHY = new Set(["true", "1"]);

export function presence(env: Record<string, string | undefined>, name: string, kind: EnvPresence["kind"]): EnvPresence {
  const raw = env[name];
  const set = typeof raw === "string" && raw.trim() !== "";
  if (kind !== "flag") return { name, kind, set };
  // ARKETA_MODE is an enum: "enabled" means it asks for live.
  const enabled = set && (name === "ARKETA_MODE" ? raw!.trim() === "live" : TRUTHY.has(raw!.trim().toLowerCase()));
  return { name, kind, set, enabled };
}

const PROVIDER_ENV: Record<ProviderId, [string, EnvPresence["kind"]][]> = {
  arketa: [["ARKETA_API_KEY", "secret"], ["ARKETA_PARTNER_ID", "config"], ["ARKETA_BASE_URL", "config"], ["ARKETA_MODE", "flag"], ["LIVE_ARKETA_ENABLED", "flag"]],
  resend: [["RESEND_API_KEY", "secret"], ["RESEND_WEBHOOK_SECRET", "secret"], ["EMAIL_FROM_ADDRESS", "config"], ["MESSAGING_ENABLED", "flag"]],
  twilio: [["TWILIO_ACCOUNT_SID", "secret"], ["TWILIO_AUTH_TOKEN", "secret"], ["TWILIO_MESSAGING_SERVICE_SID", "secret"], ["MESSAGING_ENABLED", "flag"]],
  apple_wallet: [["APPLE_PASS_TYPE_IDENTIFIER", "config"], ["APPLE_TEAM_IDENTIFIER", "config"], ["APPLE_PASS_CERTIFICATE", "secret"], ["APPLE_PASS_PRIVATE_KEY", "secret"], ["APPLE_PASS_CERT_PASSWORD", "secret"], ["APPLE_WWDR_CERTIFICATE", "secret"], ["WALLET_LIVE_ENABLED", "flag"]],
  google_wallet: [["GOOGLE_WALLET_ISSUER_ID", "config"], ["GOOGLE_WALLET_SERVICE_ACCOUNT_JSON", "secret"], ["WALLET_LIVE_ENABLED", "flag"]],
  csv: [],
};

/** Variables that MUST be present (or on) before the provider can be live. */
const REQUIRED: Record<ProviderId, string[]> = {
  arketa: ["ARKETA_API_KEY", "ARKETA_PARTNER_ID", "LIVE_ARKETA_ENABLED"],
  resend: ["RESEND_API_KEY", "EMAIL_FROM_ADDRESS", "MESSAGING_ENABLED"],
  twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_MESSAGING_SERVICE_SID", "MESSAGING_ENABLED"],
  apple_wallet: ["APPLE_PASS_TYPE_IDENTIFIER", "APPLE_TEAM_IDENTIFIER", "APPLE_PASS_CERTIFICATE", "APPLE_PASS_PRIVATE_KEY", "APPLE_WWDR_CERTIFICATE", "WALLET_LIVE_ENABLED"],
  google_wallet: ["GOOGLE_WALLET_ISSUER_ID", "GOOGLE_WALLET_SERVICE_ACCOUNT_JSON", "WALLET_LIVE_ENABLED"],
  csv: [],
};

const META: Record<ProviderId, { label: string; purpose: string }> = {
  arketa: { label: "Arketa", purpose: "System of record for schedule, bookings, attendance, payments and memberships. Read-only: this product never writes to Arketa." },
  resend: { label: "Resend (email)", purpose: "Delivers promotional and transactional email." },
  twilio: { label: "Twilio (SMS)", purpose: "Delivers promotional and transactional SMS, and receives STOP / HELP replies." },
  apple_wallet: { label: "Apple Wallet", purpose: "Issues the loyalty card as a pass. Until credentials exist the member sees a clearly labelled preview." },
  google_wallet: { label: "Google Wallet", purpose: "Issues the loyalty card as a pass. Until credentials exist the member sees a clearly labelled preview." },
  csv: { label: "CSV import", purpose: "Manual file import of studio data when the live feed is unavailable." },
};

export const PROVIDERS = Object.keys(META) as ProviderId[];

const healthNote = (h: unknown): string | null =>
  h && typeof h === "object" && typeof (h as { note?: unknown }).note === "string" ? ((h as { note: string }).note).slice(0, 200) : null;

export function buildIntegrationBoard(input: BoardInput): ProviderBoardEntry[] {
  return PROVIDERS.map((provider) => {
    const row = input.rows.find((r) => r.provider === provider) ?? null;
    const env = PROVIDER_ENV[provider].map(([n, k]) => presence(input.env, n, k));
    const credentialsStored = Boolean(input.credentialsStored[provider]);
    const has = (n: string) => {
      const e = env.find((x) => x.name === n);
      return Boolean(e && (e.kind === "flag" ? e.enabled : e.set));
    };

    let effectiveMode: EffectiveMode = "mock";
    let summary = "";
    switch (provider) {
      case "resend":
      case "twilio": {
        const mode = provider === "resend" ? input.runtime.email : input.runtime.sms;
        effectiveMode = mode;
        summary = mode === "live"
          ? "A live adapter is selected for this organization. Promotional messages additionally need the organization's own sending switch (Settings)."
          : "Messages go to the in-memory MOCK provider: nothing is delivered to any member.";
        break;
      }
      case "arketa": {
        const wantsLive = row?.mode === "live" && row.status !== "disabled";
        const live = Boolean(wantsLive && has("LIVE_ARKETA_ENABLED") && ((has("ARKETA_API_KEY") && has("ARKETA_PARTNER_ID")) || credentialsStored));
        effectiveMode = live ? "live" : "mock";
        summary = live
          ? "Live read-only sync is enabled. Only the classes read is spec-verified; every other mapping must be supplied and checked by an authorised person."
          : "Syncs are skipped (demonstration data only). No request is sent to Arketa.";
        break;
      }
      case "apple_wallet":
      case "google_wallet": {
        const mode = provider === "apple_wallet" ? input.runtime.appleWallet : input.runtime.googleWallet;
        effectiveMode = mode === "live" ? "live" : "preview";
        summary = mode === "live" ? "Pass signing credentials are configured." : "Members see a PREVIEW only. It is not a functional wallet pass.";
        break;
      }
      case "csv":
        effectiveMode = "manual";
        summary = "Manual import only. No automatic sync.";
        break;
    }

    const missing: string[] = [];
    for (const n of REQUIRED[provider]) {
      if (provider === "arketa" && (n === "ARKETA_API_KEY" || n === "ARKETA_PARTNER_ID") && credentialsStored) continue;
      if (!has(n)) missing.push(PROVIDER_ENV[provider].find(([x]) => x === n)?.[1] === "flag" ? `${n} must be switched on` : `${n} must be set`);
    }
    if (provider === "resend" || provider === "twilio") {
      if (!row || row.mode !== "live" || row.status !== "connected") missing.push(`A ${META[provider].label} connection with mode "live" and status "connected" must be recorded`);
    }
    if (provider === "arketa") {
      if (!row || row.mode !== "live" || row.status === "disabled") missing.push('An Arketa connection with mode "live" must be recorded');
      missing.push("UNVERIFIED: endpoint paths, response fields and pagination must be confirmed against the official Arketa OpenAPI document and supplied as configuration");
    }
    if (provider === "resend" || provider === "twilio") missing.push("Real-account verification has not happened: the adapter has only run against test doubles");

    return {
      provider, ...META[provider],
      stored: row ? { mode: row.mode, status: row.status, lastHealthAt: row.last_health_at, note: healthNote(row.health) } : null,
      effectiveMode,
      liveUnverified: effectiveMode === "live" && (provider === "arketa" || provider === "resend" || provider === "twilio"),
      summary, env, credentialsStored, requiredToGoLive: provider === "csv" ? [] : missing,
    };
  });
}

/** Platform-wide variables (database, auth, scheduler, encryption). */
export function platformEnv(env: Record<string, string | undefined>): EnvPresence[] {
  return ([
    ["NEXT_PUBLIC_SUPABASE_URL", "config"], ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "config"], ["SUPABASE_SERVICE_ROLE_KEY", "secret"], ["DATABASE_URL", "secret"],
    ["CRON_SECRET", "secret"], ["APP_ENCRYPTION_KEY", "secret"], ["NEXT_PUBLIC_APP_URL", "config"], ["MESSAGING_ENABLED", "flag"], ["DEMO_MODE", "flag"],
  ] as [string, EnvPresence["kind"]][]).map(([n, k]) => presence(env, n, k));
}

/**
 * Connection rows through the end-user column grants only. `config_encrypted` is deliberately absent
 * from this statement (and revoked from the `authenticated` role by migration 0006).
 */
export async function loadConnectionRows(q: Queryable, orgId: string): Promise<ConnectionRow[]> {
  const { rows } = await q.query<ConnectionRow>(
    "select provider, mode, status, last_health_at, health from integration_connections where organization_id = $1 order by provider", [orgId]);
  return rows;
}

/** Boolean-only credential presence. Must run as the trusted server context (the column is revoked from staff roles). */
export async function loadCredentialPresence(q: Queryable, orgId: string): Promise<Record<string, boolean>> {
  const { rows } = await q.query<{ provider: string; stored: boolean }>(
    "select provider, (config_encrypted is not null) as stored from integration_connections where organization_id = $1", [orgId]);
  return Object.fromEntries(rows.map((r) => [r.provider, r.stored]));
}
