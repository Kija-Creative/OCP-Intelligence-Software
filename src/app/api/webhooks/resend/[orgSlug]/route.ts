import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { rateLimit } from "@/lib/security/rate-limit";
import { logger } from "@/lib/logging/logger";
import { verifySvixSignature } from "@/modules/notifications/live-providers";
import { recordDeliveryEvent, type DeliveryEvent } from "@/modules/notifications/inbound";

const MAX_BODY = 100_000;
const EVENTS: Record<string, DeliveryEvent> = { "email.delivered": "delivered", "email.bounced": "bounced", "email.complained": "complained", "email.failed": "failed" };

/** Resend delivery webhooks (Svix-signed). Unsigned or stale requests are rejected before any parsing. */
export async function POST(request: NextRequest, ctx: { params: Promise<{ orgSlug: string }> }) {
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  if (!rateLimit(`wh-resend:${ip}`, 300, 60_000).allowed) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const secret = getEnv().RESEND_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const raw = await request.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const ok = verifySvixSignature({
    secret, id: request.headers.get("svix-id"), timestamp: request.headers.get("svix-timestamp"),
    signatureHeader: request.headers.get("svix-signature"), rawBody: raw,
  });
  if (!ok) return NextResponse.json({ error: "invalid_signature" }, { status: 401 });

  const { orgSlug } = await ctx.params;
  const db = await getDb();
  const org = (await db.query<{ id: string }>("select id from organizations where slug = $1", [orgSlug])).rows[0];
  if (!org) return NextResponse.json({ ok: true }); // do not reveal which slugs exist

  let evt: { type?: string; data?: { email_id?: string } };
  try { evt = JSON.parse(raw); } catch { return NextResponse.json({ error: "bad_json" }, { status: 400 }); }
  const mapped = evt.type ? EVENTS[evt.type] : undefined;
  if (mapped && evt.data?.email_id) {
    const r = await recordDeliveryEvent(db, { organizationId: org.id, providerMessageId: evt.data.email_id, event: mapped });
    logger.info("resend webhook", { type: evt.type, updated: r.updated });
  }
  return NextResponse.json({ ok: true });
}
