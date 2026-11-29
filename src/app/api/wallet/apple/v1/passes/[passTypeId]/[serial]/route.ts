import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { appleWebService } from "@/modules/wallet/apple-config";
import { generateApplePass } from "@/modules/wallet/apple";
import { getPassFile, loadPassContent } from "@/modules/wallet/service";

/** PassKit web service: the latest signed version of a pass (supports If-Modified-Since). */
export async function GET(req: NextRequest, { params }: { params: Promise<{ passTypeId: string; serial: string }> }) {
  const ws = appleWebService();
  if (!ws) return NextResponse.json({ error: "wallet_not_configured" }, { status: 503 });
  if (!rateLimit(`wallet-ws:${(req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim()}`, 300, 60_000).allowed) return new NextResponse(null, { status: 429 });
  const { passTypeId, serial } = await params;
  const db = await getDb();
  const r = await getPassFile(db, {
    passTypeId, expectedPassTypeId: ws.passTypeId, serial, authHeader: req.headers.get("authorization"), ifModifiedSince: req.headers.get("if-modified-since"),
    build: async (pass) => {
      const content = await loadPassContent(db, pass.organization_id, pass.member_id);
      if (!content) throw new Error("pass content unavailable");
      return generateApplePass({ serialNumber: pass.serial_number, content, webServiceBase: ws.base, credentials: ws.credentials });
    },
  });
  if (r.binary) return new NextResponse(new Uint8Array(r.binary), { status: 200, headers: r.headers });
  return new NextResponse(null, { status: r.status });
}
