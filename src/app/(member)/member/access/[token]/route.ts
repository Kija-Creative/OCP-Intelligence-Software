import { NextResponse, type NextRequest } from "next/server";
import { MEMBER_COOKIE, MEMBER_SESSION_TTL, issueMemberSessionToken, sessionCookieOptions, verifyMemberLinkToken } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { rateLimit } from "@/lib/security/rate-limit";
import { confirmMemberForAccess } from "@/modules/loyalty/portal";

/**
 * Secure-link exchange: GET /member/access/<token>.
 *
 * The token in the URL is a BEARER SECRET (anyone holding the link can open that member's card until it
 * expires), so it is never logged, never echoed back, and the response sets no-referrer. Exchange mints
 * ONE new session cookie per click ("single session per click"): the link itself is stateless and is not
 * consumed, which is deliberate: mail scanners and link previewers routinely GET links before the member
 * does, and a single-use token would then fail for the real person. Its short lifetime (see
 * SECURE_LINK_TTL_SECONDS) is the control. Invalid, tampered or expired links all behave identically.
 */
export async function GET(request: NextRequest, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const to = (path: string, search = "") => {
    const url = request.nextUrl.clone();
    url.pathname = path;
    url.search = search;
    const res = NextResponse.redirect(url, 303);
    res.headers.set("Cache-Control", "private, no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
    return res;
  };

  const ip = (request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim().slice(0, 64);
  if (!rateLimit(`member-access:${ip}`, 30, 10 * 60_000).allowed) return to("/member/signed-out", "?reason=rate_limited");

  const verified = verifyMemberLinkToken(token);
  if (!verified.ok) return to("/member/signed-out", "?reason=expired");

  await ensureDemoReady();
  const member = await confirmMemberForAccess(await getDb(), verified.payload.m, verified.payload.o);
  if (!member) return to("/member/signed-out", "?reason=expired");

  const res = to("/member");
  res.cookies.set(MEMBER_COOKIE, issueMemberSessionToken(verified.payload.m, verified.payload.o), sessionCookieOptions(MEMBER_SESSION_TTL));
  return res;
}
