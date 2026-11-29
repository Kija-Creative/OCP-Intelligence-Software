import { NextResponse, type NextRequest } from "next/server";
import { getStaffSession } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { exportReport } from "@/modules/reporting/exports";

/**
 * CSV report download. Staff only: the session is read from the signed cookie, role and studios are
 * re-read from the database, and `reports.export` is enforced in exportReport (front desk gets 403).
 * The response is never cached and always an attachment; every download is audited by the module.
 */
const NO_STORE = { "Cache-Control": "no-store" } as const;

export async function GET(request: NextRequest, ctx: { params: Promise<{ type: string }> }) {
  const session = await getStaffSession();
  if (!session) return NextResponse.json({ error: "Sign in to download reports." }, { status: 401, headers: NO_STORE });

  const limited = rateLimit(`report-export:${session.userId}`, 30, 60_000);
  if (!limited.allowed) {
    return NextResponse.json({ error: "Too many exports. Try again shortly." }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(limited.retryAfterSeconds) } });
  }

  const { type } = await ctx.params;
  // First value of each parameter only; the module's Zod schema ignores anything it does not know.
  const query: Record<string, string | undefined> = {};
  for (const [k, v] of request.nextUrl.searchParams) if (!(k in query) && k.length <= 20) query[k] = v.slice(0, 40);

  const db = await getDb();
  const result = await exportReport(db, { userId: session.userId, orgId: session.orgId, role: session.role, locationIds: session.locationIds }, type, query);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status, headers: NO_STORE });

  return new Response(`﻿${result.csv}`, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${result.filename}"`,
      "X-Content-Type-Options": "nosniff",
      "X-Export-Rows": String(result.rowCount),
      "X-Export-Truncated": String(result.truncated),
      ...NO_STORE,
    },
  });
}
