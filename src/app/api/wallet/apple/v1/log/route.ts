import { NextResponse, type NextRequest } from "next/server";
import { logger } from "@/lib/logging/logger";
import { rateLimit } from "@/lib/security/rate-limit";

/** PassKit web service: devices post diagnostic messages here. Stored only as truncated log lines. */
export async function POST(req: NextRequest) {
  if (!rateLimit(`wallet-log:${(req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim()}`, 60, 60_000).allowed) return new NextResponse(null, { status: 429 });
  const body = (await req.json().catch(() => ({}))) as { logs?: unknown };
  const logs = Array.isArray(body.logs) ? body.logs.slice(0, 20).map((l) => String(l).slice(0, 300)) : [];
  logger.info("apple wallet device log", { count: logs.length, first: logs[0] });
  return new NextResponse(null, { status: 200 });
}
