import type { Database } from "@/lib/database/types";
import { SYSTEM } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { sha256 } from "@/lib/security/crypto";

/**
 * Inbound provider events: SMS STOP/START/HELP, email bounces and complaints, delivery status.
 * Runs as the SYSTEM actor (webhooks have no user), so EVERY query is scoped to organization_id.
 */
export type SmsKeyword = "stop" | "start" | "help" | null;

const STOP = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const START = new Set(["START", "YES", "UNSTOP"]);
const HELP = new Set(["HELP", "INFO"]);

/** Carrier keyword rules: a single word, case-insensitive, ignoring surrounding whitespace/punctuation. */
export function classifyInboundSms(body: string): SmsKeyword {
  const w = body.trim().replace(/[.!?]+$/g, "").toUpperCase();
  if (STOP.has(w)) return "stop";
  if (START.has(w)) return "start";
  if (HELP.has(w)) return "help";
  return null;
}

export const normalizeAddress = (channel: "email" | "sms", address: string) => (channel === "email" ? address.trim().toLowerCase() : address.trim());

/**
 * Records an opt-out: sets promotional preference to opted_out for every matching member of the org
 * and adds a hashed suppression entry (so even a later import of the same address stays suppressed).
 * Idempotent. Returns how many members were affected.
 */
export async function applyOptOut(
  db: Database, input: { organizationId: string; channel: "email" | "sms"; address: string; reason: "stop" | "bounce" | "complaint" | "unsubscribe" },
): Promise<{ members: number }> {
  const org = input.organizationId;
  const address = normalizeAddress(input.channel, input.address);
  return db.transaction(async (tx) => {
    await tx.query(
      `insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1,$2,$3,$4)
       on conflict (organization_id, channel, address_hash) do nothing`, [org, input.channel, sha256(address), input.reason === "unsubscribe" ? "unsubscribe" : input.reason]);
    const col = input.channel === "email" ? "lower(email)" : "phone";
    const members = await tx.query<{ id: string }>(`select id from members where organization_id = $1 and ${col} = $2`, [org, address]);
    for (const m of members.rows)
      await tx.query(
        `insert into communication_preferences (organization_id, member_id, channel, category, status, source) values ($1,$2,$3,'promotional','opted_out',$4)
         on conflict (organization_id, member_id, channel, category) do update set status = 'opted_out', source = excluded.source, updated_at = now()`,
        [org, m.id, input.channel, `provider_${input.reason}`]);
    await audit(tx, { organizationId: org, actor: SYSTEM, action: `consent.opt_out.${input.reason}`, metadata: { channel: input.channel, members: members.rowCount } });
    return { members: members.rowCount };
  });
}

/**
 * START after STOP: carriers resume delivery, so we lift the hard SMS suppression, but we do NOT
 * silently re-grant promotional consent: the member's preference stays opted out until they opt in
 * themselves (portal) — a keyword reply is not a recorded marketing consent.
 */
export async function applySmsStart(db: Database, input: { organizationId: string; address: string }): Promise<void> {
  await db.query("delete from suppression_lists where organization_id = $1 and channel = 'sms' and address_hash = $2 and reason = 'stop'",
    [input.organizationId, sha256(normalizeAddress("sms", input.address))]);
}

export type DeliveryEvent = "delivered" | "failed" | "bounced" | "complained";

/** Updates a notification from a provider status callback; hard failures also suppress the address. */
export async function recordDeliveryEvent(
  db: Database, input: { organizationId: string; providerMessageId: string; event: DeliveryEvent; detail?: string },
): Promise<{ updated: boolean }> {
  const status = input.event === "delivered" ? "delivered" : "failed";
  const res = await db.query<{ id: string; channel: "email" | "sms"; member_id: string | null }>(
    `update notifications set status = $3, error = case when $3 = 'failed' then $4 else error end
      where organization_id = $1 and provider_message_id = $2 and status in ('sent', 'sending', 'delivered', 'failed')
      returning id, channel, member_id`, [input.organizationId, input.providerMessageId, status, input.detail?.slice(0, 200) ?? input.event]);
  const n = res.rows[0];
  if (!n) return { updated: false };
  if ((input.event === "bounced" || input.event === "complained") && n.member_id && n.channel === "email") {
    const m = await db.query<{ email: string | null }>("select email from members where id = $1 and organization_id = $2", [n.member_id, input.organizationId]);
    if (m.rows[0]?.email) await applyOptOut(db, { organizationId: input.organizationId, channel: "email", address: m.rows[0].email, reason: input.event === "bounced" ? "bounce" : "complaint" });
  }
  return { updated: true };
}
