import { z } from "zod";

/**
 * Typed, validated environment. Parsing is lazy and cached so importing this module
 * never throws at build time. Server-only secrets must never be read from client code.
 */
const bool = z
  .enum(["true", "false", "1", "0", ""])
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.string().default("development"),
  VERCEL_ENV: z.enum(["development", "preview", "production"]).optional(),
  NEXT_PUBLIC_APP_URL: z.string().url().optional(),

  NEXT_PUBLIC_SUPABASE_URL: z.string().url().optional(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  DATABASE_URL: z.string().optional(),

  ARKETA_API_KEY: z.string().optional(),
  ARKETA_PARTNER_ID: z.string().optional(),
  ARKETA_BASE_URL: z
    .string()
    .url()
    .default("https://us-central1-sutra-prod.cloudfunctions.net/partnerApi/v0"),
  ARKETA_MODE: z.enum(["mock", "live"]).default("mock"),

  RESEND_API_KEY: z.string().optional(),
  RESEND_WEBHOOK_SECRET: z.string().optional(),
  EMAIL_FROM_ADDRESS: z.string().optional(),

  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_MESSAGING_SERVICE_SID: z.string().optional(),

  APPLE_PASS_TYPE_IDENTIFIER: z.string().optional(),
  APPLE_TEAM_IDENTIFIER: z.string().optional(),
  APPLE_PASS_CERTIFICATE: z.string().optional(),
  APPLE_PASS_PRIVATE_KEY: z.string().optional(),
  APPLE_PASS_CERT_PASSWORD: z.string().optional(),
  APPLE_WWDR_CERTIFICATE: z.string().optional(),

  GOOGLE_WALLET_ISSUER_ID: z.string().optional(),
  GOOGLE_WALLET_SERVICE_ACCOUNT_JSON: z.string().optional(),

  CRON_SECRET: z.string().optional(),
  APP_ENCRYPTION_KEY: z.string().optional(),
  SESSION_SECRET: z.string().optional(),

  MESSAGING_ENABLED: bool,
  LIVE_ARKETA_ENABLED: bool,
  WALLET_LIVE_ENABLED: bool,
  /** Explicit opt-in for an isolated, public demonstration deployment. */
  DEMO_MODE: bool,
  /** Allow reset/reseed of the demo dataset outside local development. */
  ALLOW_DEMO_RESET: bool,
});

export type Env = z.infer<typeof schema> & {
  appEnv: "development" | "preview" | "production";
};

let cached: Env | undefined;

export function getEnv(source: Record<string, string | undefined> = process.env): Env {
  if (source === process.env && cached) return cached;
  const parsed = schema.parse(source);
  const appEnv =
    parsed.VERCEL_ENV ?? (parsed.NODE_ENV === "production" ? "production" : "development");
  const env = { ...parsed, appEnv } as Env;
  if (source === process.env) cached = env;
  return env;
}

export function resetEnvCache() {
  cached = undefined;
}

export type AuthMode = "supabase" | "demo" | "disabled";

/**
 * Authentication mode, failing CLOSED:
 *  - Supabase configured -> real Supabase Auth.
 *  - otherwise demo auth, but only in development or when DEMO_MODE=true is set
 *    explicitly (so a misconfigured production deployment never exposes demo logins).
 */
export function getAuthMode(env: Env = getEnv()): AuthMode {
  if (env.NEXT_PUBLIC_SUPABASE_URL && env.NEXT_PUBLIC_SUPABASE_ANON_KEY) return "supabase";
  if (env.appEnv !== "production" || env.DEMO_MODE) return "demo";
  return "disabled";
}

/** True when the app is running on the embedded demo database with synthetic data. */
export function isDemoData(env: Env = getEnv()): boolean {
  return !env.DATABASE_URL;
}

export function canResetDemo(env: Env = getEnv()): boolean {
  return env.appEnv === "development" || env.ALLOW_DEMO_RESET;
}
