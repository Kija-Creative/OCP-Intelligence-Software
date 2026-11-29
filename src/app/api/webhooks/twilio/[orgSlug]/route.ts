import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { rateLimit } from "@/lib/security/rate-limit";
import { logger } from "@/lib/logging/logger";
import { verifyTwilioSignature } from "@/modules/notifications/live-providers";
import { applyOptOut, applySmsStart, classifyInboundSms, recordDeliveryEvent } from "@/modules/notifications/inbound";

const MAX_BODY = 50_000;
const twiml = (message?: string) =>
  new NextResponse(`<?xml version="1.0" encoding="UTF-8"?><Response>${message ? `<Message>${message.replace(/[<&>]/g, "")}</Message>` : ""}</Response>`, { headers: { "Content-Type": "text/xml" } });

/**
 * Twilio webhook: inbound SMS (STOP / START / HELP) and message status callbacks. The signature is
 * verified against the exact public URL before anything is read from the body.
 */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgSlug: string }> }) {
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  if (!rateLimit(`wh-twilio:${ip}`, 300, 60_000).allowed) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const env = getEnv();
  if (!env.TWILIO_AUTH_TOKEN) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const params = Object.fromEntries(new URLSearchParams(raw));
  const { orgSlug } = await ctx.params;
  const base = env.NEXT_PUBLIC_APP_URL ?? new URL(request.url).origin;
  const ok = verifyTwilioSignature({ authToken: env.TWILIO_AUTH_TOKEN, url: `${base}/api/webhooks/twilio/${orgSlug}`, params, signature: request.headers.get("x-twilio-signature") });
  if (!ok) return NextResponse.json({ error: "invalid_signature" }, { status: 401 });

  const db = await getDb();
  const org = (await db.query<{ id: string; name: string }>("select id, name from organizations where slug = $1", [orgSlug])).rows[0];
  if (!org) return twiml();

  if (params.MessageStatus && params.MessageSid) {
    const event = params.MessageStatus === "delivered" ? "delivered" : ["failed", "undelivered"].includes(params.MessageStatus) ? "failed" : null;
    if (event) await recordDeliveryEvent(db, { organizationId: org.id, providerMessageId: params.MessageSid, event, detail: params.ErrorCode ? `twilio_${params.ErrorCode}` : undefined });
    return twiml();
  }

  if (params.Body && params.From) {
    const kw = classifyInboundSms(params.Body);
    if (kw === "stop") {
      const r = await applyOptOut(db, { organizationId: org.id, channel: "sms", address: params.From, reason: "stop" });
      logger.info("sms STOP processed", { members: r.members });
      return twiml(); // Twilio sends the carrier-required confirmation itself
    }
    if (kw === "start") { await applySmsStart(db, { organizationId: org.id, address: params.From }); return twiml(); }
    if (kw === "help") return twiml(`${org.name}: reply STOP to opt out. Msg & data rates may apply.`);
  }
  return twiml();
}
