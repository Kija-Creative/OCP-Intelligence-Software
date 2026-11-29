import { z } from "zod";
import type { Database, Queryable } from "@/lib/database/types";
import { SYSTEM, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { sha256, verifyToken } from "@/lib/security/crypto";
import { DEFAULT_BRANDING, mergeConfig } from "@/config/defaults";
import type { Channel } from "./policy";

/**
 * Promotional consent helpers.
 *
 * Rules enforced here (and nowhere weaker):
 *  - Only the PROMOTIONAL category is ever changed. A member who unsubscribes from marketing
 *    keeps their transactional preference (booking confirmations, reward receipts).
 *  - Unsubscribing writes BOTH the preference (opted_out) and a hashed suppression row for the
 *    member's CURRENT address, so the opt-out survives an address change race and is honoured by
 *    the eligibility engine even if the preference row is later overwritten by an import.
 *  - Every statement filters by organization_id explicitly (these helpers run as SYSTEM, which
 *    bypasses row-level security). A token or id from another tenant can never touch this tenant.
 *  - Everything is idempotent: repeating an unsubscribe changes nothing and creates no duplicate rows.
 */

export const UNSUBSCRIBE_PURPOSE = "unsubscribe";

const CHANNELS = ["email", "sms", "wallet", "in_app"] as const;

const tokenPayload = z.object({
  m: z.string().uuid(),
  o: z.string().uuid(),
  ch: z.enum(CHANNELS),
});
export type UnsubscribePayload = z.infer<typeof tokenPayload>;

export type UnsubscribeTokenResult =
  | { ok: true; payload: UnsubscribePayload }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "wrong_purpose" | "bad_payload" };

/** Verifies the signed link sent in every promotional message. Pure: no database access. */
export function readUnsubscribeToken(token: string, now: Date = new Date()): UnsubscribeTokenResult {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return { ok: false, reason: "malformed" };
  const v = verifyToken<Record<string, unknown>>(token, UNSUBSCRIBE_PURPOSE, now);
  if (!v.ok) return { ok: false, reason: v.reason };
  const parsed = tokenPayload.safeParse(v.payload);
  return parsed.success ? { ok: true, payload: parsed.data } : { ok: false, reason: "bad_payload" };
}

/** Suppression rows exist for addressable channels only; the hash matches loadMemberContexts. */
function suppressionKey(channel: Channel, m: { email: string | null; phone: string | null }): string | null {
  if (channel === "email") return m.email ? sha256(m.email.toLowerCase()) : null;
  if (channel === "sms") return m.phone ? sha256(m.phone) : null;
  return null;
}

export type UnsubscribeOutcome =
  | { status: "unsubscribed"; changed: boolean; suppressionCreated: boolean }
  | { status: "member_not_found" };

/**
 * Opts a member out of PROMOTIONAL messages on one channel. Safe to call repeatedly.
 * `source` records where the opt-out came from (e.g. "unsubscribe_link", "sms_stop").
 */
export async function unsubscribeMember(
  db: Database,
  input: { organizationId: string; memberId: string; channel: Channel; source?: string; reason?: "unsubscribe" | "stop"; actor?: Actor },
): Promise<UnsubscribeOutcome> {
  const org = input.organizationId;
  const actor = input.actor ?? SYSTEM;
  return db.transaction(async (tx) => {
    const m = await tx.query<{ email: string | null; phone: string | null }>(
      "select email, phone from members where id = $1 and organization_id = $2", [input.memberId, org]);
    if (!m.rows[0]) return { status: "member_not_found" } as const;

    // Only writes when the status actually changes, so a repeat is a true no-op.
    const pref = await tx.query<{ id: string }>(
      `insert into communication_preferences (organization_id, member_id, channel, category, status, source, updated_at)
       values ($1, $2, $3, 'promotional', 'opted_out', $4, now())
       on conflict (organization_id, member_id, channel, category)
       do update set status = 'opted_out', source = excluded.source, updated_at = now()
         where communication_preferences.status <> 'opted_out'
       returning id`, [org, input.memberId, input.channel, input.source ?? "unsubscribe_link"]);

    let suppressionCreated = false;
    const key = suppressionKey(input.channel, m.rows[0]);
    if (key && (input.channel === "email" || input.channel === "sms")) {
      const s = await tx.query<{ id: string }>(
        `insert into suppression_lists (organization_id, channel, address_hash, reason) values ($1, $2, $3, $4)
         on conflict (organization_id, channel, address_hash) do nothing returning id`,
        [org, input.channel, key, input.reason ?? "unsubscribe"]);
      suppressionCreated = s.rows.length > 0;
    }

    const changed = pref.rows.length > 0 || suppressionCreated;
    if (changed)
      await audit(tx, {
        organizationId: org, actor, action: "consent.unsubscribed", entityType: "member", entityId: input.memberId,
        metadata: { channel: input.channel, category: "promotional", source: input.source ?? "unsubscribe_link", suppression_created: suppressionCreated },
      });
    return { status: "unsubscribed", changed, suppressionCreated } as const;
  });
}

export type UnsubscribeWithTokenOutcome =
  | (Extract<UnsubscribeOutcome, { status: "unsubscribed" }> & { organizationId: string; channel: Channel })
  | { status: "invalid_token"; reason: Exclude<UnsubscribeTokenResult, { ok: true }>["reason"] }
  | { status: "member_not_found" };

/** The public unsubscribe flow: verify the signed token, then apply it. Never called on GET. */
export async function unsubscribeWithToken(db: Database, token: string, now: Date = new Date()): Promise<UnsubscribeWithTokenOutcome> {
  const t = readUnsubscribeToken(token, now);
  if (!t.ok) return { status: "invalid_token", reason: t.reason };
  const out = await unsubscribeMember(db, {
    organizationId: t.payload.o, memberId: t.payload.m, channel: t.payload.ch, source: "unsubscribe_link", reason: "unsubscribe",
  });
  if (out.status === "member_not_found") return out;
  return { ...out, organizationId: t.payload.o, channel: t.payload.ch };
}

export type OptInOutcome =
  | { status: "opted_in"; changed: boolean; suppressionCleared: boolean; blockedByHardSuppression: boolean }
  | { status: "member_not_found" };

/**
 * Records EXPLICIT promotional consent for one member and channel. Call this only from a
 * member-initiated flow (their own preferences screen, a signed consent form): a booking email
 * address is never consent. Re-opting-in removes only the suppression that the member's own
 * unsubscribe created; bounce / complaint / manual suppressions are never lifted here, so the
 * member may stay unreachable until an administrator resolves them (`blockedByHardSuppression`).
 */
export async function optInMember(
  db: Database,
  input: { organizationId: string; memberId: string; channel: Channel; source: string; consentTextVersion?: string; actor?: Actor },
): Promise<OptInOutcome> {
  const org = input.organizationId;
  const actor = input.actor ?? { kind: "member" as const, memberId: input.memberId };
  return db.transaction(async (tx) => {
    const m = await tx.query<{ email: string | null; phone: string | null }>(
      "select email, phone from members where id = $1 and organization_id = $2", [input.memberId, org]);
    if (!m.rows[0]) return { status: "member_not_found" } as const;

    const pref = await tx.query<{ id: string }>(
      `insert into communication_preferences (organization_id, member_id, channel, category, status, source, consent_text_version, updated_at)
       values ($1, $2, $3, 'promotional', 'opted_in', $4, $5, now())
       on conflict (organization_id, member_id, channel, category)
       do update set status = 'opted_in', source = excluded.source, consent_text_version = excluded.consent_text_version, updated_at = now()
         where communication_preferences.status <> 'opted_in'
       returning id`, [org, input.memberId, input.channel, input.source, input.consentTextVersion ?? null]);

    let suppressionCleared = false;
    let blocked = false;
    const key = suppressionKey(input.channel, m.rows[0]);
    if (key && (input.channel === "email" || input.channel === "sms")) {
      const removed = await tx.query(
        "delete from suppression_lists where organization_id = $1 and channel = $2 and address_hash = $3 and reason in ('unsubscribe', 'stop')",
        [org, input.channel, key]);
      suppressionCleared = removed.rowCount > 0;
      const remaining = await tx.query("select 1 from suppression_lists where organization_id = $1 and channel = $2 and address_hash = $3", [org, input.channel, key]);
      blocked = remaining.rows.length > 0;
    }

    const changed = pref.rows.length > 0 || suppressionCleared;
    if (changed)
      await audit(tx, {
        organizationId: org, actor, action: "consent.opted_in", entityType: "member", entityId: input.memberId,
        metadata: { channel: input.channel, category: "promotional", source: input.source, suppression_cleared: suppressionCleared, blocked_by_hard_suppression: blocked },
      });
    return { status: "opted_in", changed, suppressionCleared, blockedByHardSuppression: blocked } as const;
  });
}

/** Current promotional status for one member/channel (read helper for pages and tests). */
export async function promotionalStatus(q: Queryable, organizationId: string, memberId: string, channel: Channel): Promise<"opted_in" | "opted_out" | "unknown"> {
  const { rows } = await q.query<{ status: "opted_in" | "opted_out" | "unknown" }>(
    "select status from communication_preferences where organization_id = $1 and member_id = $2 and channel = $3 and category = 'promotional'",
    [organizationId, memberId, channel]);
  return rows[0]?.status ?? "unknown";
}

export interface UnsubscribeContext {
  organizationName: string;
  supportEmail: string;
  primaryColor: string;
  /** Already opted out of promotional messages on this channel (shown without needing another click). */
  alreadyOptedOut: boolean;
}

/**
 * What the public unsubscribe page may show for a VERIFIED token: the organization's public identity and
 * whether the opt-out is already in place. Returns null when the (organization, member) pair does not
 * exist, so a validly signed token for a deleted member reveals nothing. Read-only.
 */
export async function loadUnsubscribeContext(q: Queryable, p: UnsubscribePayload): Promise<UnsubscribeContext | null> {
  const { rows } = await q.query<{ name: string; branding: unknown }>(
    `select o.name, s.branding from organizations o join organization_settings s on s.organization_id = o.id
      where o.id = $1 and o.status = 'active' and exists (select 1 from members m where m.id = $2 and m.organization_id = o.id)`, [p.o, p.m]);
  if (!rows[0]) return null;
  const b = mergeConfig(DEFAULT_BRANDING, rows[0].branding);
  return {
    organizationName: b.name || rows[0].name,
    supportEmail: b.supportEmail,
    primaryColor: b.primaryColor,
    alreadyOptedOut: (await promotionalStatus(q, p.o, p.m, p.ch)) === "opted_out",
  };
}
