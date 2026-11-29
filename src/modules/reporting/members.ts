import { z } from "zod";
import type { Database, Queryable } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { DEFAULT_RETENTION_CONFIG, mergeConfig, type RetentionConfig } from "@/config/defaults";
import { getMemberCard, LoyaltyError, postAdjustment, reverseLedgerEntry, type MemberCard } from "@/modules/loyalty/service";
import { evaluateMemberRisk, type RiskRunResult } from "@/modules/retention/service";
import { addDays } from "@/lib/time";
import type { RiskClass, RiskFactor } from "@/modules/retention/scoring";

/**
 * Member directory, member profile, retention views and the staff actions behind them.
 *
 * Reads take a `Queryable`; pages pass the staff transaction so row-level security applies.
 * Mutations take a `Database` because some of them need two steps: an RLS-checked read as the
 * staff member (proves the entity is visible to them), then the privileged service call
 * (`loyalty_accounts` is deliberately not writable by the staff role, only by the loyalty engine).
 * Every mutation writes an audit record with identifiers and counts only.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PAGE_SIZE = 50;

export const RISK_CLASSES: readonly RiskClass[] = ["at_risk", "declining", "inactive", "healthy", "insufficient_history"];
export const RISK_LABELS: Record<RiskClass, string> = {
  at_risk: "At risk", declining: "Declining", inactive: "Inactive", healthy: "Healthy", insufficient_history: "Insufficient history",
};
export const RISK_TONE: Record<RiskClass, "bad" | "warn" | "neutral" | "good"> = {
  at_risk: "bad", declining: "warn", inactive: "neutral", healthy: "good", insufficient_history: "neutral",
};
export const MEMBERSHIP_TYPES = ["unlimited", "class_pack", "intro_offer", "drop_in", "other", "none"] as const;
export const MEMBERSHIP_LABELS: Record<string, string> = {
  unlimited: "Unlimited", class_pack: "Class pack", intro_offer: "Intro offer", drop_in: "Drop-in", other: "Other", none: "No membership",
};

// ---------------------------------------------------------------------------
// Search / filter parsing (everything from the URL is validated here)
// ---------------------------------------------------------------------------

/** Escapes LIKE/ILIKE wildcards so user text is matched literally (used with `escape '\'`). */
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Trims, collapses whitespace and caps the length; empty input means "no search". */
export function normalizeSearch(raw: string | undefined | null): string | undefined {
  const t = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  return t.length ? t : undefined;
}

export type MemberSort = "name" | "risk" | "last_attended" | "stamps";
export const MEMBER_SORTS: Record<MemberSort, string> = {
  name: "Name",
  risk: "Highest risk score",
  last_attended: "Longest since last class",
  stamps: "Most stamps",
};

export interface MemberQuery {
  search?: string;
  riskClass?: RiskClass | "unscored";
  membershipType?: string;
  loyalty?: "yes" | "no";
  excluded?: boolean;
  locationId?: string;
  sort: MemberSort;
  page: number;
}

type RawParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export function parseMemberQuery(sp: RawParams, allowedStudios: string[]): MemberQuery {
  const risk = first(sp.risk);
  const mt = first(sp.membership);
  const loyalty = first(sp.loyalty);
  const outreach = first(sp.outreach);
  const studio = first(sp.studio);
  const sort = first(sp.sort);
  const page = Number.parseInt(first(sp.page) ?? "1", 10);
  return {
    search: normalizeSearch(first(sp.q)),
    riskClass: risk === "unscored" ? "unscored" : (RISK_CLASSES as readonly string[]).includes(risk ?? "") ? (risk as RiskClass) : undefined,
    membershipType: mt && (MEMBERSHIP_TYPES as readonly string[]).includes(mt) ? mt : undefined,
    loyalty: loyalty === "yes" || loyalty === "no" ? loyalty : undefined,
    excluded: outreach === "excluded" ? true : undefined,
    locationId: studio && UUID_RE.test(studio) && allowedStudios.includes(studio) ? studio : undefined,
    sort: sort && sort in MEMBER_SORTS ? (sort as MemberSort) : "name",
    page: Number.isFinite(page) ? Math.min(100_000, Math.max(1, page)) : 1,
  };
}

// ---------------------------------------------------------------------------
// Member directory
// ---------------------------------------------------------------------------

export interface MemberListRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  status: string;
  excluded: boolean;
  studioName: string | null;
  membershipType: string | null;
  membershipStatus: string | null;
  planName: string | null;
  lastAttendedAt: Date | null;
  riskClass: RiskClass | null;
  riskScore: number | null;
  riskAsOf: string | null;
  loyaltyEnrolled: boolean;
  lifetimeStamps: number | null;
}

export interface MemberListResult { rows: MemberListRow[]; total: number; page: number; pageSize: number; pageCount: number }

/**
 * "Current membership" preference, identical to the `current_memberships` view (migration 0009): active, then
 * frozen, then anything else; newest first. The view is not granted to the staff database role, so reading it
 * under row-level security fails; this reads the table (which RLS does protect) with the same ordering.
 */
const CURRENT_MEMBERSHIP_ORDER = "case ms.status when 'active' then 1 when 'frozen' then 2 else 3 end, ms.as_of desc, ms.id";

const ORDER_SQL: Record<MemberSort, string> = {
  name: "lower(m.last_name), lower(m.first_name), m.id",
  risk: "rs.score desc nulls last, lower(m.last_name), lower(m.first_name), m.id",
  last_attended: "att.last_att asc nulls first, lower(m.last_name), lower(m.first_name), m.id",
  stamps: "la.lifetime_stamps desc nulls last, lower(m.last_name), lower(m.first_name), m.id",
};

export async function listMembers(q: Queryable, organizationId: string, query: MemberQuery, pageSize = PAGE_SIZE): Promise<MemberListResult> {
  const params: unknown[] = [organizationId];
  const p = (v: unknown) => (params.push(v), `$${params.length}`);
  const where = ["m.organization_id = $1"];
  if (query.search) {
    // Parameterised and wildcard-escaped: "100%" or "a_b" is matched literally, never as a pattern.
    const like = p(`%${escapeLike(query.search)}%`);
    where.push(`((m.first_name || ' ' || m.last_name) ilike ${like} escape '\\' or coalesce(m.email, '') ilike ${like} escape '\\')`);
  }
  if (query.riskClass === "unscored") where.push("rs.classification is null");
  else if (query.riskClass) where.push(`rs.classification = ${p(query.riskClass)}`);
  if (query.membershipType) where.push(`cm.membership_type = ${p(query.membershipType)}`);
  if (query.loyalty === "yes") where.push("la.id is not null");
  if (query.loyalty === "no") where.push("la.id is null");
  if (query.excluded) where.push("m.excluded");
  if (query.locationId) where.push(`m.preferred_location_id = ${p(query.locationId)}`);
  const limit = p(pageSize);
  const offset = p((query.page - 1) * pageSize);

  const { rows } = await q.query<{
    id: string; first_name: string; last_name: string; email: string | null; status: string; excluded: boolean; studio_name: string | null;
    membership_type: string | null; membership_status: string | null; plan_name: string | null; last_att: Date | null;
    classification: RiskClass | null; score: number | null; risk_as_of: string | null; account_id: string | null; lifetime_stamps: number | null; total: number;
  }>(
    `select m.id, m.first_name, m.last_name, m.email, m.status, m.excluded, loc.name as studio_name,
            cm.membership_type, cm.status as membership_status, cm.plan_name, att.last_att,
            rs.classification, rs.score, rs.as_of::text as risk_as_of, la.id as account_id, la.lifetime_stamps,
            (count(*) over ())::int as total
       from members m
       left join locations loc on loc.id = m.preferred_location_id
       left join lateral (
            select ms.membership_type, ms.status, ms.plan_name from membership_snapshots ms
             where ms.member_id = m.id and ms.organization_id = m.organization_id
             order by ${CURRENT_MEMBERSHIP_ORDER} limit 1) cm on true
       left join lateral (
            select s.classification, s.score, s.as_of from member_risk_snapshots s
             where s.member_id = m.id and s.organization_id = m.organization_id order by s.as_of desc limit 1) rs on true
       left join lateral (
            select ae.occurred_at as last_att from attendance_events ae
             where ae.organization_id = m.organization_id and ae.member_id = m.id and ae.status = 'checked_in' and ae.verified
             order by ae.occurred_at desc limit 1) att on true
       left join lateral (
            select a.id, a.lifetime_stamps from loyalty_accounts a
             where a.member_id = m.id and a.organization_id = m.organization_id and a.status <> 'closed'
             order by a.enrolled_at desc limit 1) la on true
      where ${where.join(" and ")}
      order by ${ORDER_SQL[query.sort]}
      limit ${limit} offset ${offset}`, params);
  const total = rows[0]?.total ?? 0;
  return {
    total, page: query.page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)),
    rows: rows.map((r) => ({
      id: r.id, firstName: r.first_name, lastName: r.last_name, email: r.email, status: r.status, excluded: r.excluded, studioName: r.studio_name,
      membershipType: r.membership_type, membershipStatus: r.membership_status, planName: r.plan_name, lastAttendedAt: r.last_att,
      riskClass: r.classification, riskScore: r.score, riskAsOf: r.risk_as_of, loyaltyEnrolled: r.account_id !== null, lifetimeStamps: r.lifetime_stamps,
    })),
  };
}

// ---------------------------------------------------------------------------
// Member profile
// ---------------------------------------------------------------------------

const factorSchema = z.object({ key: z.string(), label: z.string(), subscore: z.number(), weight: z.number(), points: z.number(), detail: z.string() });

/** Factors are stored as JSON by the risk engine; anything malformed degrades to "no breakdown". */
export function parseFactors(v: unknown): RiskFactor[] {
  const r = z.array(factorSchema).safeParse(v);
  return r.success ? (r.data as RiskFactor[]) : [];
}

export interface MemberProfile {
  member: {
    id: string; firstName: string; lastName: string; email: string | null; status: string; excluded: boolean; exclusionReason: string | null;
    joinedAt: Date | null; studioName: string | null; isDemo: boolean;
  };
  membership: { type: string; planName: string | null; status: string; startedAt: Date | null; endsAt: Date | null; creditsRemaining: number | null } | null;
  risk: { asOf: string; score: number; classification: RiskClass; factors: RiskFactor[]; daysSinceLast: number | null; configVersion: number } | null;
  riskHistory: { asOf: string; score: number; classification: RiskClass }[];
  consents: { channel: string; category: string; status: string; source: string | null; updatedAt: Date }[];
  attendance: { id: string; occurredAt: Date; status: "checked_in" | "no_show"; verified: boolean; classId: string; className: string; locationName: string; instructorName: string | null }[];
  upcoming: { id: string; status: string; classId: string; startsAt: Date; className: string; locationName: string }[];
  account: { id: string; status: string; lifetimeStamps: number; enrolledAt: Date } | null;
  ledger: { id: string; entryType: string; stamps: number; lifetimeAfter: number; reason: string | null; createdAt: Date; reversed: boolean; reversible: boolean }[];
  card: MemberCard | null;
}

export async function loadMemberProfile(q: Queryable, input: { organizationId: string; memberId: string; now: Date }): Promise<MemberProfile | null> {
  const { organizationId: org, memberId: id } = input;
  const m = await q.query<{
    id: string; first_name: string; last_name: string; email: string | null; status: string; excluded: boolean; exclusion_reason: string | null;
    joined_at: Date | null; is_demo: boolean; studio_name: string | null;
  }>(
    `select m.id, m.first_name, m.last_name, m.email, m.status, m.excluded, m.exclusion_reason, m.joined_at, m.is_demo, loc.name as studio_name
       from members m left join locations loc on loc.id = m.preferred_location_id
      where m.id = $1 and m.organization_id = $2`, [id, org]);
  const row = m.rows[0];
  if (!row) return null;

  const mem = await q.query<{ membership_type: string; plan_name: string | null; status: string; started_at: Date | null; ends_at: Date | null; credits_remaining: number | null }>(
    `select ms.membership_type, ms.plan_name, ms.status, ms.started_at, ms.ends_at, ms.credits_remaining from membership_snapshots ms
      where ms.member_id = $1 and ms.organization_id = $2 order by ${CURRENT_MEMBERSHIP_ORDER} limit 1`, [id, org]);
  const risk = await q.query<{ as_of: string; score: number; classification: RiskClass; factors: unknown; days_since_last_attendance: number | null; config_version: number }>(
    `select as_of::text as as_of, score, classification, factors, days_since_last_attendance, config_version
       from member_risk_snapshots where member_id = $1 and organization_id = $2 order by as_of desc limit 6`, [id, org]);
  const consents = await q.query<{ channel: string; category: string; status: string; source: string | null; updated_at: Date }>(
    "select channel, category, status, source, updated_at from communication_preferences where member_id = $1 and organization_id = $2 order by category, channel", [id, org]);
  const attendance = await q.query<{
    id: string; occurred_at: Date; status: "checked_in" | "no_show"; verified: boolean; class_id: string; class_name: string | null; location_name: string; instructor_name: string | null;
  }>(
    `select ae.id, ae.occurred_at, ae.status, ae.verified, c.id as class_id, ct.name as class_name, l.name as location_name, i.name as instructor_name
       from attendance_events ae
       join classes c on c.id = ae.class_id
       join locations l on l.id = ae.location_id
       left join class_types ct on ct.id = c.class_type_id
       left join instructors i on i.id = c.instructor_id
      where ae.member_id = $1 and ae.organization_id = $2
      order by ae.occurred_at desc, ae.id limit 20`, [id, org]);
  const upcoming = await q.query<{ id: string; status: string; class_id: string; starts_at: Date; class_name: string | null; location_name: string }>(
    `select r.id, r.status, c.id as class_id, c.starts_at, ct.name as class_name, l.name as location_name
       from reservations r
       join classes c on c.id = r.class_id
       join locations l on l.id = c.location_id
       left join class_types ct on ct.id = c.class_type_id
      where r.member_id = $1 and r.organization_id = $2 and r.status in ('confirmed', 'waitlisted') and c.status = 'scheduled' and c.starts_at >= $3
      order by c.starts_at, r.id limit 20`, [id, org, input.now.toISOString()]);
  const acct = await q.query<{ id: string; status: string; lifetime_stamps: number; enrolled_at: Date }>(
    `select id, status, lifetime_stamps, enrolled_at from loyalty_accounts
      where member_id = $1 and organization_id = $2 and status <> 'closed' order by enrolled_at desc limit 1`, [id, org]);
  const account = acct.rows[0] ?? null;
  const ledger = account
    ? await q.query<{ id: string; entry_type: string; stamps: number; lifetime_after: number; reason: string | null; created_at: Date; reversed: boolean }>(
        `select l.id, l.entry_type, l.stamps, l.lifetime_after, l.reason, l.created_at,
                exists (select 1 from loyalty_ledger x where x.reverses_entry_id = l.id) as reversed
           from loyalty_ledger l where l.account_id = $1 and l.organization_id = $2
          order by l.created_at desc, l.id desc limit 15`, [account.id, org])
    : { rows: [] };
  const card = await getMemberCard(q, id);

  const r0 = risk.rows[0];
  return {
    member: {
      id: row.id, firstName: row.first_name, lastName: row.last_name, email: row.email, status: row.status, excluded: row.excluded,
      exclusionReason: row.exclusion_reason, joinedAt: row.joined_at, studioName: row.studio_name, isDemo: row.is_demo,
    },
    membership: mem.rows[0] ? { type: mem.rows[0].membership_type, planName: mem.rows[0].plan_name, status: mem.rows[0].status, startedAt: mem.rows[0].started_at, endsAt: mem.rows[0].ends_at, creditsRemaining: mem.rows[0].credits_remaining } : null,
    risk: r0 ? { asOf: r0.as_of, score: r0.score, classification: r0.classification, factors: parseFactors(r0.factors), daysSinceLast: r0.days_since_last_attendance, configVersion: r0.config_version } : null,
    riskHistory: risk.rows.map((r) => ({ asOf: r.as_of, score: r.score, classification: r.classification })),
    consents: consents.rows.map((c) => ({ channel: c.channel, category: c.category, status: c.status, source: c.source, updatedAt: c.updated_at })),
    attendance: attendance.rows.map((a) => ({ id: a.id, occurredAt: a.occurred_at, status: a.status, verified: a.verified, classId: a.class_id, className: a.class_name ?? "Class", locationName: a.location_name, instructorName: a.instructor_name })),
    upcoming: upcoming.rows.map((u) => ({ id: u.id, status: u.status, classId: u.class_id, startsAt: u.starts_at, className: u.class_name ?? "Class", locationName: u.location_name })),
    account: account ? { id: account.id, status: account.status, lifetimeStamps: account.lifetime_stamps, enrolledAt: account.enrolled_at } : null,
    ledger: ledger.rows.map((l) => ({
      id: l.id, entryType: l.entry_type, stamps: l.stamps, lifetimeAfter: l.lifetime_after, reason: l.reason, createdAt: l.created_at,
      reversed: l.reversed, reversible: l.entry_type !== "reversal" && !l.reversed,
    })),
    card,
  };
}

// ---------------------------------------------------------------------------
// Staff actions on a member (validated, audited; the server actions are thin wrappers)
// ---------------------------------------------------------------------------

const uuidField = z.string().regex(UUID_RE, "Invalid identifier.");
const reasonField = z.string().trim().min(3, "Enter a reason (at least 3 characters).").max(300, "Keep the reason under 300 characters.");

export const exclusionInput = z.object({
  memberId: uuidField,
  excluded: z.enum(["true", "false"]).transform((v) => v === "true"),
  reason: reasonField,
});
export const adjustmentInput = z.object({
  memberId: uuidField,
  stamps: z.coerce.number("Enter a whole number of stamps.").int("Stamps must be a whole number.")
    .min(-1000, "Adjustments are limited to 1,000 stamps at a time.").max(1000, "Adjustments are limited to 1,000 stamps at a time.")
    .refine((n) => n !== 0, "Enter a non-zero number of stamps."),
  reason: reasonField,
});
export const reversalInput = z.object({ memberId: uuidField, entryId: uuidField, reason: reasonField });

/** First human-readable validation message of a failed Zod parse. */
export const firstIssue = (e: z.ZodError) => e.issues[0]?.message ?? "Check the form and try again.";

export type MemberAdminErrorCode = "member_not_found" | "not_enrolled" | "entry_not_found" | "forbidden";
export class MemberAdminError extends Error {
  constructor(public code: MemberAdminErrorCode, message: string) {
    super(message);
  }
}

/** Maps service errors to messages that are safe to show staff (never raw database errors). */
export function describeAdminError(e: unknown): string {
  if (e instanceof MemberAdminError) return e.message;
  if (e instanceof LoyaltyError) {
    const map: Record<string, string> = {
      invalid_delta: "Enter a non-zero whole number of stamps.",
      reason_required: "A reason is required.",
      account_not_found: "This member has no loyalty account.",
      negative_balance: "That would take the stamp total below zero.",
      entry_not_found: "That ledger entry was not found.",
      cannot_reverse_reversal: "A reversal cannot itself be reversed.",
      already_reversed: "That entry has already been reversed.",
    };
    return map[e.code] ?? "The loyalty change could not be applied.";
  }
  return "Something went wrong and nothing was changed. Please try again.";
}

/**
 * Sets or clears the administrative exclusion from automated outreach. Runs as the staff member,
 * so RLS decides whether they may write. The reason is kept on the member row while excluded;
 * the audit record carries identifiers and the reason's length only.
 */
export async function setMemberExclusion(
  db: Database,
  input: { organizationId: string; memberId: string; excluded: boolean; reason: string; staffUserId: string },
): Promise<{ excluded: boolean; changed: boolean }> {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new MemberAdminError("forbidden", "A reason is required.");
  return withActor(db, { kind: "staff", userId: input.staffUserId }, async (tx) => {
    const before = await tx.query<{ excluded: boolean }>("select excluded from members where id = $1 and organization_id = $2", [input.memberId, input.organizationId]);
    if (!before.rows[0]) throw new MemberAdminError("member_not_found", "Member not found.");
    let updated = 0;
    try {
      updated = (await tx.query(
        "update members set excluded = $3, exclusion_reason = $4 where id = $1 and organization_id = $2 returning id",
        [input.memberId, input.organizationId, input.excluded, input.excluded ? reason : null])).rowCount;
    } catch (e) {
      // Roles without write access are refused by the database (missing grant / RLS), not just by the UI.
      if ((e as { code?: string }).code !== "42501") throw e;
    }
    if (updated === 0) throw new MemberAdminError("forbidden", "You do not have permission to change this member.");
    await audit(tx, {
      organizationId: input.organizationId, actor: { kind: "staff", userId: input.staffUserId },
      action: "member.exclusion_changed", entityType: "member", entityId: input.memberId,
      metadata: { excluded: input.excluded, was_excluded: before.rows[0].excluded, reason_length: reason.length },
    });
    return { excluded: input.excluded, changed: before.rows[0].excluded !== input.excluded };
  });
}

/** Posts a stamp adjustment through the loyalty service (append-only ledger, compensating entries). */
export async function adjustMemberStamps(
  db: Database,
  input: { organizationId: string; memberId: string; stampsDelta: number; reason: string; staffUserId: string; now?: Date },
) {
  // Step 1, as the staff member (RLS): the member's account must be visible to them in this organization.
  const acct = await withActor(db, { kind: "staff", userId: input.staffUserId }, (tx) => tx.query<{ id: string }>(
    `select a.id from loyalty_accounts a join members m on m.id = a.member_id
      where a.member_id = $1 and a.organization_id = $2 and m.organization_id = $2 and a.status <> 'closed'
      order by a.enrolled_at desc limit 1`, [input.memberId, input.organizationId]));
  if (!acct.rows[0]) throw new MemberAdminError("not_enrolled", "This member is not enrolled in the loyalty program.");
  // Step 2: the privileged, transactional ledger write (also writes its own audit record).
  return db.transaction((tx) => postAdjustment(tx, {
    organizationId: input.organizationId, accountId: acct.rows[0].id, stampsDelta: input.stampsDelta, reason: input.reason,
    staffUserId: input.staffUserId, now: input.now,
  }));
}

/** Compensates one earlier ledger entry of this member. */
export async function reverseMemberLedgerEntry(
  db: Database,
  input: { organizationId: string; memberId: string; entryId: string; reason: string; staffUserId: string },
) {
  const entry = await withActor(db, { kind: "staff", userId: input.staffUserId }, (tx) => tx.query<{ id: string; entry_type: string; reversed: boolean }>(
    `select l.id, l.entry_type, exists (select 1 from loyalty_ledger x where x.reverses_entry_id = l.id) as reversed
       from loyalty_ledger l where l.id = $1 and l.organization_id = $2 and l.member_id = $3`, [input.entryId, input.organizationId, input.memberId]));
  if (!entry.rows[0]) throw new MemberAdminError("entry_not_found", "That ledger entry was not found for this member.");
  // Checked here (before the service) so a stale form gets the accurate message even when the balance is too low to reverse.
  if (entry.rows[0].entry_type === "reversal") throw new LoyaltyError("cannot_reverse_reversal", "A reversal cannot itself be reversed");
  if (entry.rows[0].reversed) throw new LoyaltyError("already_reversed", "This entry has already been reversed");
  return db.transaction((tx) => reverseLedgerEntry(tx, {
    organizationId: input.organizationId, entryId: input.entryId, reason: input.reason, staffUserId: input.staffUserId,
  }));
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export async function loadRetentionSettings(q: Queryable, organizationId: string): Promise<{ cfg: RetentionConfig; usingDefaults: boolean }> {
  const { rows } = await q.query<{ retention_config: unknown }>("select retention_config from organization_settings where organization_id = $1", [organizationId]);
  const raw = rows[0]?.retention_config;
  const empty = !raw || typeof raw !== "object" || Object.keys(raw as object).length === 0;
  return { cfg: mergeConfig(DEFAULT_RETENTION_CONFIG, raw), usingDefaults: empty };
}

/** The documented scoring formula in words, with this organization's configured numbers filled in. */
export function describeRiskFormula(cfg: RetentionConfig): string[] {
  const w = cfg.weights;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return [
    `Score (0 to 100) = 100 × (${w.recency} × recency + ${w.cadenceDecline} × decline + ${w.absoluteInactivity} × time away + ${w.cancellations} × cancellations), minus ${cfg.upcomingBookingCredit} points when the member has an upcoming booking.`,
    `Recency: days since the last class divided by the member's own usual gap between classes. 0 when the ratio is ${cfg.gapRatio.zeroAt} or lower, 1 when it is ${cfg.gapRatio.fullAt} or higher, linear in between.`,
    `Decline: how far the recent rate (last ${cfg.recentWindowDays} days) has dropped from the member's own baseline (the ${cfg.baselineWindowDays} days before that). A ${pct(cfg.declineFullAt)} drop counts as a full decline.`,
    `Time away: days since the last class divided by ${cfg.thresholds.inactiveDays}, capped at 1.`,
    `Cancellations: cancellations in the last ${cfg.recentWindowDays} days divided by (cancellations + classes attended).`,
    `Classes: inactive at ${cfg.thresholds.inactiveDays} or more days without a class; at risk at a score of ${cfg.thresholds.atRisk} or more; declining at ${cfg.thresholds.declining} or more; otherwise healthy. Members with fewer than ${cfg.minHistoryClasses} classes in the last ${cfg.recentWindowDays + cfg.baselineWindowDays} days, or who enrolled within ${cfg.newMemberDays} days, are "insufficient history".`,
  ];
}

export interface RiskDistribution { counts: Record<RiskClass, number>; total: number; evaluatedOn: string | null }

const emptyCounts = (): Record<RiskClass, number> => ({ healthy: 0, declining: 0, at_risk: 0, inactive: 0, insufficient_history: 0 });

/** Latest snapshot per member, counted by classification. */
export async function riskDistribution(q: Queryable, organizationId: string): Promise<RiskDistribution> {
  const { rows } = await q.query<{ classification: RiskClass; n: number; as_of: string }>(
    `with latest as (select distinct on (member_id) member_id, classification, as_of::text as as_of from member_risk_snapshots
                      where organization_id = $1 order by member_id, as_of desc)
     select classification, count(*)::int as n, max(as_of) as as_of from latest group by 1`, [organizationId]);
  const counts = emptyCounts();
  let evaluatedOn: string | null = null;
  for (const r of rows) {
    counts[r.classification] = r.n;
    if (!evaluatedOn || r.as_of > evaluatedOn) evaluatedOn = r.as_of;
  }
  return { counts, total: Object.values(counts).reduce((s, n) => s + n, 0), evaluatedOn };
}

export interface RiskHistoryRow { asOf: string; counts: Record<RiskClass, number>; total: number }

/** Classification counts for the most recent `snapshots` evaluation dates, newest first. */
export async function riskHistory(q: Queryable, organizationId: string, snapshots = 10): Promise<RiskHistoryRow[]> {
  const { rows } = await q.query<{ as_of: string; classification: RiskClass; n: number }>(
    `with d as (select distinct as_of from member_risk_snapshots where organization_id = $1 order by as_of desc limit $2)
     select s.as_of::text as as_of, s.classification, count(*)::int as n
       from member_risk_snapshots s join d on d.as_of = s.as_of
      where s.organization_id = $1 group by 1, 2 order by 1 desc`, [organizationId, snapshots]);
  const by = new Map<string, Record<RiskClass, number>>();
  for (const r of rows) (by.get(r.as_of) ?? by.set(r.as_of, emptyCounts()).get(r.as_of)!)[r.classification] = r.n;
  return [...by.entries()].map(([asOf, counts]) => ({ asOf, counts, total: Object.values(counts).reduce((s, n) => s + n, 0) }));
}

export interface RiskListRow {
  memberId: string;
  /** Null when the viewer lacks members.view: identities are never fetched for them. */
  firstName: string | null;
  lastName: string | null;
  excluded: boolean;
  studioName: string | null;
  asOf: string;
  score: number;
  classification: RiskClass;
  daysSinceLast: number | null;
  factors: RiskFactor[];
}

export interface RiskListInput {
  organizationId: string;
  now: Date;
  classes: RiskClass[];
  locationId?: string;
  classTypeId?: string;
  /** Window for the "attended this class type" filter. */
  lookbackDays: number;
  includeNames: boolean;
  page: number;
  pageSize?: number;
}

/** Members whose latest snapshot is in `classes`, highest score first. */
export async function riskList(q: Queryable, i: RiskListInput): Promise<{ rows: RiskListRow[]; total: number; pageSize: number }> {
  const pageSize = i.pageSize ?? 25;
  const names = i.includeNames ? "m.first_name, m.last_name" : "null::text as first_name, null::text as last_name";
  const { rows } = await q.query<{
    member_id: string; first_name: string | null; last_name: string | null; excluded: boolean; studio_name: string | null; as_of: string;
    score: number; classification: RiskClass; days_since_last_attendance: number | null; factors: unknown; total: number;
  }>(
    `with latest as (
        select distinct on (member_id) member_id, as_of, score, classification, factors, days_since_last_attendance
          from member_risk_snapshots where organization_id = $1 order by member_id, as_of desc)
     select l.member_id, ${names}, m.excluded, loc.name as studio_name, l.as_of::text as as_of, l.score, l.classification,
            l.days_since_last_attendance, l.factors, (count(*) over ())::int as total
       from latest l
       join members m on m.id = l.member_id and m.organization_id = $1
       left join locations loc on loc.id = m.preferred_location_id
      where l.classification = any($2::text[])
        and ($3::uuid is null or m.preferred_location_id = $3::uuid)
        and ($4::uuid is null or exists (
              select 1 from attendance_events ae join classes c on c.id = ae.class_id
               where ae.organization_id = $1 and ae.member_id = l.member_id and ae.status = 'checked_in'
                 and ae.occurred_at >= $5::timestamptz and c.class_type_id = $4::uuid))
      order by l.score desc, l.days_since_last_attendance desc nulls last, l.member_id
      limit $6 offset $7`,
    [i.organizationId, i.classes, i.locationId ?? null, i.classTypeId ?? null, addDays(i.now, -i.lookbackDays).toISOString(), pageSize, (i.page - 1) * pageSize]);
  return {
    pageSize, total: rows[0]?.total ?? 0,
    rows: rows.map((r) => ({
      memberId: r.member_id, firstName: r.first_name, lastName: r.last_name, excluded: r.excluded, studioName: r.studio_name, asOf: r.as_of,
      score: r.score, classification: r.classification, daysSinceLast: r.days_since_last_attendance, factors: parseFactors(r.factors),
    })),
  };
}

/** Recomputes risk snapshots for the whole organization and audits who ran it. */
export async function runRiskEvaluation(db: Database, input: { organizationId: string; staffUserId: string; now?: Date }): Promise<RiskRunResult> {
  const result = await evaluateMemberRisk(db, { organizationId: input.organizationId, now: input.now });
  await audit(db, {
    organizationId: input.organizationId, actor: { kind: "staff", userId: input.staffUserId },
    action: "retention.risk_evaluation_run", entityType: "organization", entityId: input.organizationId,
    metadata: { evaluated: result.evaluated, as_of: result.asOf, ...result.byClass },
  });
  return result;
}
