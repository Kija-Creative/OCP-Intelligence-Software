import type { Database } from "@/lib/database/types";
import { logger } from "@/lib/logging/logger";
import { contentHash } from "./pass-content";
import { buildLoyaltyObject, GoogleWalletClient, type GoogleCredentials } from "./google";
import { loadPassContent, type WalletPassRow } from "./service";

/** Pushes changed stamp balances / reward counts to Google Wallet objects. Idempotent: unchanged passes are skipped. */
export async function updateGooglePasses(
  db: Database, input: { organizationId: string; orgSlug: string; credentials: GoogleCredentials; client?: GoogleWalletClient; now?: Date },
): Promise<{ checked: number; updated: number; failed: number }> {
  const client = input.client ?? new GoogleWalletClient(input.credentials);
  const passes = await db.query<WalletPassRow>("select * from wallet_passes where organization_id = $1 and platform = 'google' and status = 'active'", [input.organizationId]);
  const out = { checked: passes.rowCount, updated: 0, failed: 0 };
  for (const p of passes.rows) {
    const content = await loadPassContent(db, input.organizationId, p.member_id);
    if (!content) continue;
    const hash = contentHash(content);
    if (hash === p.last_content_hash) continue;
    try {
      const obj = buildLoyaltyObject({ issuerId: input.credentials.issuerId, orgSlug: input.orgSlug, serial: p.serial_number, content });
      await client.patchObject(obj.id, { loyaltyPoints: obj.loyaltyPoints, secondaryLoyaltyPoints: obj.secondaryLoyaltyPoints, textModulesData: obj.textModulesData });
      await db.query("update wallet_passes set last_content_hash = $2, pass_version = pass_version + 1, last_updated_at = $3 where id = $1", [p.id, hash, (input.now ?? new Date()).toISOString()]);
      out.updated++;
    } catch (e) {
      out.failed++; // left unchanged so the next run retries
      logger.warn("google wallet update failed", { pass: p.id, error: e instanceof Error ? e.message : "error" });
    }
  }
  return out;
}
