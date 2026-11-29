import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { verifyToken } from "@/lib/security/crypto";
import { rateLimit } from "@/lib/security/rate-limit";
import { applyOptOut } from "@/modules/notifications/inbound";

/**
 * RFC 8058 one-click unsubscribe target (the `List-Unsubscribe` header URL). It accepts POST only:
 * a GET must never change state because mail scanners prefetch links. The signed token identifies
 * the member and channel; an invalid or expired token changes nothing.
 */
export async function POST(request: NextRequest) {
  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  if (!rateLimit(`unsub:${ip}`, 30, 60_000).allowed) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  const token = request.nextUrl.searchParams.get("t") ?? "";
  const v = verifyToken<{ m: string; o: string; ch: "email" | "sms" }>(token, "unsubscribe");
  if (!v.ok) return NextResponse.json({ error: "invalid_token" }, { status: 400 });
  const db = await getDb();
  const m = (await db.query<{ email: string | null; phone: string | null }>("select email, phone from members where id = $1 and organization_id = $2", [v.payload.m, v.payload.o])).rows[0];
  const address = v.payload.ch === "email" ? m?.email : m?.phone;
  if (address) await applyOptOut(db, { organizationId: v.payload.o, channel: v.payload.ch, address, reason: "unsubscribe" });
  return NextResponse.json({ ok: true });
}

export const GET = () => NextResponse.json({ error: "method_not_allowed" }, { status: 405, headers: { Allow: "POST" } });
