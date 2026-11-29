import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM, type Actor } from "@/lib/database/actor";
import { sha256 } from "@/lib/security/crypto";

/**
 * Personal-data export and erasure for ONE member. Both are scoped to the organization and audited.
 *
 * EXPORT returns everything we hold about the member (profile, consent, loyalty, reservations, attendance,
 * purchases, notifications metadata). Message bodies are not stored, so none are exported.
 *
 * ERASURE anonymises the member rather than deleting rows: financial and loyalty history must stay
 * internally consistent (append-only ledger, revenue reporting, audit trail), but nothing in what remains
 * identifies the person. The hashed address stays on the suppression list ON PURPOSE so a person who asked
 * to be forgotten is never messaged again if the studio system re-imports them.
 */
export interface MemberExport {
  exportedAt: string;
  member: Record<string, unknown>;
  tables: Record<string, Record<string, unknown>[]>;
}

const TABLES: { name: string; sql: string }[] = [
  { name: "communication_preferences", sql: "select channel, category, status, source, consent_text_version, updated_at from communication_preferences where organization_id = $1 and member_id = $2" },
  { name: "loyalty_accounts", sql: "select account_code, status, enrolled_at, lifetime_stamps from loyalty_accounts where organization_id = $1 and member_id = $2" },
  { name: "loyalty_ledger", sql: "select entry_type, stamps, reason, created_at from loyalty_ledger where organization_id = $1 and member_id = $2 order by created_at" },
  { name: "issued_rewards", sql: "select status, issued_at, expires_at from issued_rewards where organization_id = $1 and member_id = $2" },
  { name: "reward_redemptions", sql: "select redeemed_at, method, notes from reward_redemptions where organization_id = $1 and member_id = $2" },
  { name: "reservations", sql: "select status, booked_at, canceled_at, booking_channel, payment_type from reservations where organization_id = $1 and member_id = $2 order by booked_at" },
  { name: "attendance_events", sql: "select status, occurred_at, verified from attendance_events where organization_id = $1 and member_id = $2 order by occurred_at" },
  { name: "membership_snapshots", sql: "select membership_type, plan_name, status, started_at, ends_at, credits_remaining from membership_snapshots where organization_id = $1 and member_id = $2" },
  { name: "purchase_records", sql: "select purchased_at, kind, description, amount_cents, refunded_cents from purchase_records where organization_id = $1 and member_id = $2 order by purchased_at" },
  { name: "notifications", sql: "select channel, kind, status, template_key, sent_at from notifications where organization_id = $1 and member_id = $2 order by created_at" },
];

export async function exportMemberData(db: Database, input: { organizationId: string; memberId: string; actor: Actor }): Promise<MemberExport | null> {
  const m = await db.query<Record<string, unknown>>(
    "select id, first_name, last_name, email, phone, joined_at, status, excluded, created_at from members where id = $2 and organization_id = $1", [input.organizationId, input.memberId]);
  if (!m.rows[0]) return null;
  const tables: MemberExport["tables"] = {};
  for (const t of TABLES) tables[t.name] = (await db.query<Record<string, unknown>>(t.sql, [input.organizationId, input.memberId])).rows;
  await audit(db, { organizationId: input.organizationId, actor: input.actor, action: "privacy.export", entityType: "member", entityId: input.memberId });
  return { exportedAt: new Date().toISOString(), member: m.rows[0], tables };
}

export async function eraseMemberData(db: Database, input: { organizationId: string; memberId: string; actor: Actor; reason: string }): Promise<{ erased: boolean }> {
  if (input.reason.trim().length < 3) throw new Error("A reason is required to erase a member");
  return db.transaction(async (tx) => {
    const m = await tx.query<{ email: string | null; phone: string | null }>("select email, phone from members where id = $2 and organization_id = $1 for update", [input.organizationId, input.memberId]);
    if (!m.rows[0]) return { erased: false };
    // Keep a hashed suppression for each address so a re-import never re-subscribes the person.
    if (m.rows[0].email)
      await tx.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'email',$2,'manual') on conflict do nothing", [input.organizationId, sha256(m.rows[0].email.trim().toLowerCase())]);
    if (m.rows[0].phone)
      await tx.query("insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,'sms',$2,'manual') on conflict do nothing", [input.organizationId, sha256(m.rows[0].phone.trim())]);

    await tx.query(
      `update members set first_name = 'Erased', last_name = 'Member', email = null, phone = null, status = 'inactive', excluded = true,
              exclusion_reason = 'erased at member request', preferred_location_id = null, auth_user_id = null where id = $2 and organization_id = $1`, [input.organizationId, input.memberId]);
    await tx.query("update communication_preferences set status = 'opted_out', source = 'erasure', updated_at = now() where organization_id = $1 and member_id = $2", [input.organizationId, input.memberId]);
    await tx.query("update loyalty_accounts set status = 'closed' where organization_id = $1 and member_id = $2", [input.organizationId, input.memberId]);
    await tx.query("update issued_rewards set status = 'voided', void_reason = 'member erased' where organization_id = $1 and member_id = $2 and status = 'available'", [input.organizationId, input.memberId]);
    await tx.query("update wallet_passes set status = 'voided' where organization_id = $1 and member_id = $2", [input.organizationId, input.memberId]);
    await tx.query("delete from wallet_devices where pass_id in (select id from wallet_passes where organization_id = $1 and member_id = $2)", [input.organizationId, input.memberId]);
    await audit(tx, { organizationId: input.organizationId, actor: input.actor ?? SYSTEM, action: "privacy.erase", entityType: "member", entityId: input.memberId, metadata: { reason: input.reason.slice(0, 200) } });
    return { erased: true };
  });
}
