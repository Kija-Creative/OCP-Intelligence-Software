import { createHmac, timingSafeEqual } from "node:crypto";
import { ProviderError, type MessageProvider, type OutboundMessage, type SendResult } from "./providers";

/**
 * LIVE provider adapters (Resend email, Twilio SMS) and webhook signature verification.
 *
 * STATUS: written against the providers' public documentation and exercised only with
 * recorded-shape test doubles (tests/unit/live-providers.test.ts). They have NOT been run against
 * the real services (no accounts/credentials in this environment). They can never be selected
 * unless every live-sending condition holds (see resolveProviders in providers.ts).
 */
type FetchLike = typeof fetch;

const retryable = (status: number) => status === 429 || status >= 500;

export class ResendEmailProvider implements MessageProvider {
  readonly name = "resend";
  readonly channel = "email" as const;
  readonly mode = "live" as const;
  constructor(private cfg: { apiKey: string; from: string; fetchImpl?: FetchLike }) {
    if (!cfg.apiKey || !cfg.from) throw new Error("Resend requires an API key and a verified sender address");
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const headers: Record<string, string> = {};
    if (msg.unsubscribeUrl) headers["List-Unsubscribe"] = `<${msg.unsubscribeUrl}>`;
    let res: Response;
    try {
      res = await (this.cfg.fetchImpl ?? fetch)("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.cfg.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": msg.idempotencyKey },
        body: JSON.stringify({ from: this.cfg.from, to: [msg.to], subject: msg.subject ?? "", text: msg.body, headers }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ProviderError("Could not reach the email provider", true);
    }
    if (!res.ok) throw new ProviderError(`Email provider rejected the message (HTTP ${res.status})`, retryable(res.status));
    const json = (await res.json().catch(() => null)) as { id?: string } | null;
    if (!json?.id) throw new ProviderError("Email provider returned no message id", false);
    return { providerMessageId: json.id };
  }
}

/** Twilio error codes that mean "never send to this number again" (carrier/recipient opt-out). */
export const TWILIO_OPT_OUT_CODE = 21610;

export class TwilioSmsProvider implements MessageProvider {
  readonly name = "twilio";
  readonly channel = "sms" as const;
  readonly mode = "live" as const;
  constructor(private cfg: { accountSid: string; authToken: string; messagingServiceSid: string; statusCallback?: string; fetchImpl?: FetchLike }) {
    if (!/^AC[0-9a-f]{32}$/i.test(cfg.accountSid)) throw new Error("Invalid Twilio account SID");
    if (!cfg.authToken || !cfg.messagingServiceSid) throw new Error("Twilio requires an auth token and a messaging service SID");
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const body = new URLSearchParams({ To: msg.to, MessagingServiceSid: this.cfg.messagingServiceSid, Body: msg.body });
    if (this.cfg.statusCallback) body.set("StatusCallback", this.cfg.statusCallback);
    let res: Response;
    try {
      res = await (this.cfg.fetchImpl ?? fetch)(`https://api.twilio.com/2010-04-01/Accounts/${this.cfg.accountSid}/Messages.json`, {
        method: "POST",
        headers: { Authorization: `Basic ${Buffer.from(`${this.cfg.accountSid}:${this.cfg.authToken}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
        body, signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ProviderError("Could not reach the SMS provider", true);
    }
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { code?: number } | null;
      const optOut = err?.code === TWILIO_OPT_OUT_CODE;
      throw new ProviderError(optOut ? "Recipient has opted out of SMS (Twilio 21610)" : `SMS provider rejected the message (HTTP ${res.status})`, !optOut && retryable(res.status));
    }
    const json = (await res.json().catch(() => null)) as { sid?: string } | null;
    if (!json?.sid) throw new ProviderError("SMS provider returned no message sid", false);
    return { providerMessageId: json.sid };
  }
}

// ---------------------------------------------------------------------------
// Webhook signature verification (constant-time, replay-limited)
// ---------------------------------------------------------------------------

const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Resend webhooks are signed with Svix: headers svix-id, svix-timestamp, svix-signature
 * ("v1,<base64>" possibly several, space separated). signed content = `${id}.${timestamp}.${rawBody}`,
 * HMAC-SHA256 keyed with the base64-decoded part of the `whsec_...` secret.
 */
export function verifySvixSignature(input: {
  secret: string; id: string | null; timestamp: string | null; signatureHeader: string | null; rawBody: string; now?: Date; toleranceSeconds?: number;
}): boolean {
  const { secret, id, timestamp, signatureHeader, rawBody } = input;
  if (!secret || !id || !timestamp || !signatureHeader) return false;
  const ts = Number(timestamp);
  const now = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > (input.toleranceSeconds ?? 300)) return false; // replay protection
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
  return signatureHeader.split(" ").some((part) => {
    const [version, sig] = part.split(",");
    return version === "v1" && Boolean(sig) && safeEq(sig, expected);
  });
}

/**
 * Twilio: X-Twilio-Signature = base64(HMAC-SHA1(authToken, fullUrl + sorted(key+value of POST params))).
 * `fullUrl` must be the exact public URL Twilio called.
 */
export function verifyTwilioSignature(input: { authToken: string; url: string; params: Record<string, string>; signature: string | null }): boolean {
  if (!input.authToken || !input.signature) return false;
  const data = Object.keys(input.params).sort().reduce((acc, k) => acc + k + input.params[k], input.url);
  const expected = createHmac("sha1", input.authToken).update(data).digest("base64");
  return safeEq(input.signature, expected);
}

/** Test helper / documentation of the exact signing recipe (also used by tests to build valid requests). */
export function signSvix(secret: string, id: string, timestamp: string, rawBody: string): string {
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64")}`;
}
export function signTwilio(authToken: string, url: string, params: Record<string, string>): string {
  return createHmac("sha1", authToken).update(Object.keys(params).sort().reduce((a, k) => a + k + params[k], url)).digest("base64");
}
