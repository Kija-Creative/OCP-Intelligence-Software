import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { appleWebService } from "@/modules/wallet/apple-config";
import { listUpdatedSerials } from "@/modules/wallet/service";

/** PassKit web service: which passes registered to this device changed since `passesUpdatedSince`. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ device: string; passTypeId: string }> }) {
  const ws = appleWebService();
  if (!ws) return NextResponse.json({ error: "wallet_not_configured" }, { status: 503 });
  if (!rateLimit(`wallet-ws:${(req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim()}`, 300, 60_000).allowed) return new NextResponse(null, { status: 429 });
  const { device, passTypeId } = await params;
  const r = await listUpdatedSerials(await getDb(), { deviceId: device, passTypeId, expectedPassTypeId: ws.passTypeId, since: req.nextUrl.searchParams.get("passesUpdatedSince") });
  return r.body ? NextResponse.json(r.body, { status: r.status }) : new NextResponse(null, { status: r.status });
}
