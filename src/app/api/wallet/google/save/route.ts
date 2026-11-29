import { NextResponse } from "next/server";
import { getDb } from "@/lib/database";
import { getEnv } from "@/config/env";
import { getMemberSession } from "@/lib/auth/session";
import { loadOrgView } from "@/lib/context";
import { publicLogoUrl } from "@/lib/security/urls";
import { buildLoyaltyClass, buildLoyaltyObject, googleCredentialsFromEnv, signSaveToWalletUrl } from "@/modules/wallet/google";
import { ensureWalletPass, loadPassContent } from "@/modules/wallet/service";

/**
 * Member-authenticated redirect to "Save to Google Wallet" for THEIR OWN pass. Refuses (404) unless
 * the issuer credentials exist and WALLET_LIVE_ENABLED is on; a preview is never presented as a pass.
 */
export async function GET() {
  const session = await getMemberSession();
  if (!session) return NextResponse.json({ error: "signed_out" }, { status: 401 });
  const env = getEnv();
  const credentials = env.WALLET_LIVE_ENABLED ? googleCredentialsFromEnv(env) : null;
  if (!credentials || !env.NEXT_PUBLIC_APP_URL) return NextResponse.json({ error: "google_wallet_unavailable", message: "Google Wallet is not enabled for this studio yet. Your browser card works everywhere." }, { status: 404 });
  const db = await getDb();
  const content = await loadPassContent(db, session.orgId, session.memberId);
  const org = (await db.query<{ slug: string }>("select slug from organizations where id = $1", [session.orgId])).rows[0];
  if (!content || !org) return NextResponse.json({ error: "no_loyalty_account" }, { status: 404 });
  const branding = (await loadOrgView(db, session.orgId))?.branding;
  const pass = await ensureWalletPass(db, { organizationId: session.orgId, memberId: session.memberId, platform: "google" });
  const url = await signSaveToWalletUrl({
    credentials, origins: [new URL(env.NEXT_PUBLIC_APP_URL).origin],
    classes: [buildLoyaltyClass({ issuerId: credentials.issuerId, orgSlug: org.slug, content, logoUrl: publicLogoUrl(branding?.logoUrl, env.NEXT_PUBLIC_APP_URL) })],
    objects: [buildLoyaltyObject({ issuerId: credentials.issuerId, orgSlug: org.slug, serial: pass.serial_number, content })],
  });
  return NextResponse.redirect(url, 302);
}
