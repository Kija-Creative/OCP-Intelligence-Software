import { NextResponse } from "next/server";
import { getDb } from "@/lib/database";
import { getMemberSession } from "@/lib/auth/session";
import { appleWebService } from "@/modules/wallet/apple-config";
import { generateApplePass } from "@/modules/wallet/apple";
import { ensureWalletPass, loadPassContent } from "@/modules/wallet/service";

/**
 * Member-authenticated download of THEIR OWN Apple Wallet pass. Refuses (404) unless real signing
 * credentials are configured and WALLET_LIVE_ENABLED is on: an unsigned pass is never served.
 */
export async function GET() {
  const session = await getMemberSession();
  if (!session) return NextResponse.json({ error: "signed_out" }, { status: 401 });
  const ws = appleWebService();
  if (!ws) return NextResponse.json({ error: "apple_wallet_unavailable", message: "Apple Wallet is not enabled for this studio yet. Your browser card works everywhere." }, { status: 404 });
  const db = await getDb();
  const content = await loadPassContent(db, session.orgId, session.memberId);
  if (!content) return NextResponse.json({ error: "no_loyalty_account" }, { status: 404 });
  const pass = await ensureWalletPass(db, { organizationId: session.orgId, memberId: session.memberId, platform: "apple" });
  const file = generateApplePass({ serialNumber: pass.serial_number, content, webServiceBase: ws.base, credentials: ws.credentials });
  return new NextResponse(new Uint8Array(file), { headers: { "Content-Type": "application/vnd.apple.pkpass", "Content-Disposition": 'attachment; filename="loyalty-card.pkpass"', "Cache-Control": "private, no-store" } });
}
