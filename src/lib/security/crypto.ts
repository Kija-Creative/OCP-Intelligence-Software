import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cryptographic helpers. Keys are derived per purpose from APP_ENCRYPTION_KEY with
 * HMAC-SHA256 so a token signed for one purpose can never be replayed for another.
 */
const DEV_KEY = "ocp-intelligence-insecure-development-key-do-not-use-in-production";

export function masterKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = env.APP_ENCRYPTION_KEY;
  const isProd = env.VERCEL_ENV === "production" || (env.NODE_ENV === "production" && !env.VERCEL_ENV && !env.DEMO_MODE);
  if (!raw) {
    if (isProd) throw new Error("APP_ENCRYPTION_KEY is required in production");
    return createHash("sha256").update(DEV_KEY).digest();
  }
  if (raw.length < 32) throw new Error("APP_ENCRYPTION_KEY must be at least 32 characters");
  return createHash("sha256").update(raw).digest();
}

export function deriveKey(purpose: string, env?: Record<string, string | undefined>): Buffer {
  return createHmac("sha256", masterKey(env)).update(`purpose:${purpose}`).digest();
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** AES-256-GCM. Output format: v1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptJson(value: unknown, purpose = "integration-config"): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveKey(purpose), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptJson<T = unknown>(payload: string, purpose = "integration-config"): T {
  const [v, iv, tag, ct] = payload.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("Unsupported ciphertext format");
  const decipher = createDecipheriv("aes-256-gcm", deriveKey(purpose), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const pt = Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]);
  return JSON.parse(pt.toString("utf8")) as T;
}

export type TokenResult<T> = { ok: true; payload: T } | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_purpose" };

/**
 * Compact signed token: base64url(json).base64url(hmac). Purpose-bound and expiring.
 * Used for member secure links, reward redemption QR tokens and unsubscribe links.
 */
export function signToken<T extends Record<string, unknown>>(
  payload: T,
  purpose: string,
  ttlSeconds: number,
  now: Date = new Date(),
): string {
  const body = Buffer.from(
    JSON.stringify({ ...payload, p: purpose, exp: Math.floor(now.getTime() / 1000) + ttlSeconds }),
  ).toString("base64url");
  const sig = createHmac("sha256", deriveKey(`token:${purpose}`)).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyToken<T extends Record<string, unknown>>(
  token: string,
  purpose: string,
  now: Date = new Date(),
): TokenResult<T> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return { ok: false, reason: "malformed" };
  const expected = createHmac("sha256", deriveKey(`token:${purpose}`)).update(body).digest("base64url");
  if (!safeEqual(sig, expected)) return { ok: false, reason: "bad_signature" };
  let parsed: (T & { p?: string; exp?: number }) | undefined;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!parsed || parsed.p !== purpose) return { ok: false, reason: "wrong_purpose" };
  if (typeof parsed.exp !== "number" || parsed.exp * 1000 < now.getTime()) return { ok: false, reason: "expired" };
  return { ok: true, payload: parsed };
}

// No 0/O/1/I/L: codes are read aloud and typed at the front desk.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export function randomCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
