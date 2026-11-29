import type { Database, Queryable } from "@/lib/database/types";
import { SYSTEM, withActor, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { addDays } from "@/lib/time";
import { randomCode, signToken, verifyToken } from "@/lib/security/crypto";
import {
  crossedMilestones,
  cycleState,
  earnedMilestones,
  evaluateEligibility,
  nextMilestone,
  normalizeRedemptionCode,
  resolveBonus,
  type IneligibleReason,
  type MilestoneRule,
  type ProgramConfig,
  type PromotionCandidate,
} from "./rules";

// ---------------------------------------------------------------------------
// Row loading
// ---------------------------------------------------------------------------

interface ProgramRow {
  id: string;
  organization_id: string;
  name: string;
  cycle_length: number;
  stamps_per_class: number;
  historical_credit_enabled: boolean;
  historical_credit_cutoff: string | null;
  max_stamp_multiplier: number;
  eligibility: ProgramConfig["eligibility"];
}

export interface AccountRow {
  id: string;
  organization_id: string;
  program_id: string;
  member_id: string;
  account_code: string;
  status: "active" | "suspended" | "closed";
  enrolled_at: Date;
  lifetime_stamps: number;
}

interface RuleRow {
  id: string;
  name: string;
  milestone_stamps: number;
  repeat_each_cycle: boolean;
  expiration_days: number | null;
  fulfillment_cost_cents: number;
  retail_value_cents: number;
  inventory_remaining: number | null;
  requires_staff_fulfillment: boolean;
  applicable_location_ids: string[] | null;
  reward_type: string;
}

export async function getActiveProgram(tx: Queryable, orgId: string): Promise<ProgramRow | null> {
  const { rows } = await tx.query<ProgramRow>(
    `select id, organization_id, name, cycle_length, stamps_per_class, historical_credit_enabled,
            historical_credit_cutoff::text as historical_credit_cutoff, max_stamp_multiplier, eligibility
       from loyalty_programs where organization_id = $1 and status = 'active'`,
    [orgId],
  );
  return rows[0] ?? null;
}

export const toProgramConfig = (p: ProgramRow): ProgramConfig => ({
  id: p.id,
  cycleLength: p.cycle_length,
  stampsPerClass: p.stamps_per_class,
  historicalCreditEnabled: p.historical_credit_enabled,
  historicalCreditCutoff: p.historical_credit_cutoff,
  maxStampMultiplier: p.max_stamp_multiplier,
  eligibility: p.eligibility ?? {},
});

const toMilestoneRule = (r: RuleRow): MilestoneRule => ({
  id: r.id,
  milestoneStamps: r.milestone_stamps,
  repeatEachCycle: r.repeat_each_cycle,
});

async function loadRules(tx: Queryable, programId: string): Promise<RuleRow[]> {
  const { rows } = await tx.query<RuleRow>(
    `select id, name, milestone_stamps, repeat_each_cycle, expiration_days, fulfillment_cost_cents,
            retail_value_cents, inventory_remaining, requires_staff_fulfillment, applicable_location_ids, reward_type
       from reward_rules where program_id = $1 and is_active order by milestone_stamps`,
    [programId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Enrolment
// ---------------------------------------------------------------------------

const accountPrefix = (slug: string) => slug.replace(/[^a-z0-9]/gi, "").slice(0, 3).toUpperCase().padEnd(3, "X");

/**
 * Creates the member's unique loyalty account. Idempotent: enrolling twice returns the
 * same account. Callers must have verified the member's identity first.
 */
export async function enrollMember(
  tx: Queryable,
  input: { organizationId: string; memberId: string; actor?: Actor; now?: Date },
): Promise<{ account: AccountRow; created: boolean }> {
  const program = await getActiveProgram(tx, input.organizationId);
  if (!program) throw new LoyaltyError("no_active_program", "No active loyalty program for this organization");

  const existing = await tx.query<AccountRow>(
    "select * from loyalty_accounts where program_id = $1 and member_id = $2",
    [program.id, input.memberId],
  );
  if (existing.rows[0]) return { account: existing.rows[0], created: false };

  const org = await tx.query<{ slug: string }>("select slug from organizations where id = $1", [input.organizationId]);
  const prefix = accountPrefix(org.rows[0]?.slug ?? "ocp");
  const inserted = await tx.query<AccountRow>(
    `insert into loyalty_accounts (organization_id, program_id, member_id, account_code, enrolled_at)
     select $1, $2, m.id, $3, $4 from members m where m.id = $5 and m.organization_id = $1
     on conflict (program_id, member_id) do nothing
     returning *`,
    [input.organizationId, program.id, `${prefix}-${randomCode(6)}`, (input.now ?? new Date()).toISOString(), input.memberId],
  );
  if (!inserted.rows[0]) {
    // Either lost a concurrent-enrolment race (return the winner) or the member is not in this org.
    const again = await tx.query<AccountRow>(
      "select * from loyalty_accounts where program_id = $1 and member_id = $2",
      [program.id, input.memberId],
    );
    if (again.rows[0]) return { account: again.rows[0], created: false };
    throw new LoyaltyError("member_not_found", "Member does not belong to this organization");
  }
  await audit(tx, {
    organizationId: input.organizationId,
    actor: input.actor ?? SYSTEM,
    action: "loyalty.enrolled",
    entityType: "loyalty_account",
    entityId: inserted.rows[0].id,
  });
  return { account: inserted.rows[0], created: true };
}

// ---------------------------------------------------------------------------
// Promotions: record the terms that applied when the member booked
// ---------------------------------------------------------------------------

/**
 * Enrols a reservation in every active promotion whose class selector matches. By
 * default only reservations made AFTER the promotion began qualify; `any_booking`
 * promotions also accept pre-existing bookings. The terms in force are snapshotted.
 */
export async function enrollReservationInPromotions(
  tx: Queryable,
  input: { organizationId: string; reservationId: string; now?: Date },
): Promise<number> {
  const now = (input.now ?? new Date()).toISOString();
  const res = await tx.query(
    `insert into promotion_enrollments (organization_id, promotion_id, member_id, class_id, reservation_id, enrolled_at, terms_snapshot)
     select r.organization_id, p.id, r.member_id, r.class_id, r.id, $3::timestamptz,
            jsonb_build_object('promotion_name', p.name, 'multiplier', p.multiplier, 'min_action', p.min_action,
                               'max_bonus_stamps_per_member', p.max_bonus_stamps_per_member,
                               'max_bonus_stamps_total', p.max_bonus_stamps_total, 'terms', p.terms,
                               'starts_at', p.starts_at, 'ends_at', p.ends_at, 'applied_at', $3::timestamptz)
       from reservations r
       join classes c on c.id = r.class_id
       join promotions p on p.organization_id = r.organization_id and p.status = 'active'
      where r.id = $2 and r.organization_id = $1 and r.status = 'confirmed' and c.status <> 'canceled'
        and $3::timestamptz >= p.starts_at and $3::timestamptz < p.ends_at
        and c.starts_at >= p.starts_at and c.starts_at < p.ends_at
        and (p.min_action = 'any_booking' or r.booked_at >= p.starts_at)
        -- member_eligibility: campaign promotions are offered only to the members the campaign actually messaged
        and (not (p.member_eligibility ? 'campaign_recipients') or exists (
              select 1 from campaign_recipients cr where cr.campaign_id = p.campaign_id and cr.member_id = r.member_id
                 and cr.status in ('queued', 'sent', 'converted')))
        and (not (p.class_selector ? 'class_ids') or c.id::text in (select jsonb_array_elements_text(p.class_selector->'class_ids')))
        and (not (p.class_selector ? 'class_type_ids') or c.class_type_id::text in (select jsonb_array_elements_text(p.class_selector->'class_type_ids')))
        and (not (p.class_selector ? 'location_ids') or c.location_id::text in (select jsonb_array_elements_text(p.class_selector->'location_ids')))
     on conflict (promotion_id, member_id, class_id) do nothing`,
    [input.organizationId, input.reservationId, now],
  );
  return res.rowCount;
}

// ---------------------------------------------------------------------------
// Earning stamps from verified attendance
// ---------------------------------------------------------------------------

export type AwardOutcome =
  | { status: "awarded"; stamps: number; bonusStamps: number; lifetime: number; rewardsIssued: number; promotionId: string | null }
  | { status: "duplicate" }
  | { status: "ineligible"; reasons: IneligibleReason[] }
  | { status: "not_enrolled" }
  | { status: "not_found" }
  | { status: "no_program" };

interface FactsRow {
  member_id: string;
  class_id: string;
  location_id: string;
  status: "checked_in" | "no_show";
  verified: boolean;
  occurred_at: Date;
  class_status: "scheduled" | "canceled" | "completed";
  class_type_id: string | null;
  reservation_status: "confirmed" | "canceled" | "late_canceled" | "waitlisted" | null;
  booking_channel: string | null;
  membership_type: string | null;
}

/**
 * Awards stamps for one attendance event. Safe to call repeatedly and concurrently:
 *  - the account row is locked, serialising balance updates for that member
 *  - (organization_id, source_event_id) is unique, so a repeat can never double-credit
 * Must run inside a transaction (pass a transaction handle).
 */
export async function processAttendanceEvent(
  tx: Queryable,
  input: { organizationId: string; attendanceEventId: string; now?: Date },
): Promise<AwardOutcome> {
  const now = input.now ?? new Date();
  const { rows: fr } = await tx.query<FactsRow>(
    `select ae.member_id, ae.class_id, ae.location_id, ae.status, ae.verified, ae.occurred_at,
            c.status as class_status, c.class_type_id,
            r.status as reservation_status, r.booking_channel,
            coalesce(nullif(r.payment_type, 'unknown'), cm.membership_type) as membership_type
       from attendance_events ae
       join classes c on c.id = ae.class_id
       left join reservations r on r.id = ae.reservation_id
       left join current_memberships cm on cm.member_id = ae.member_id
      where ae.id = $1 and ae.organization_id = $2`,
    [input.attendanceEventId, input.organizationId],
  );
  const facts = fr[0];
  if (!facts) return { status: "not_found" };

  const program = await getActiveProgram(tx, input.organizationId);
  if (!program) return { status: "no_program" };

  // Lock the account: concurrent events for one member are applied one at a time.
  const { rows: ar } = await tx.query<AccountRow>(
    "select * from loyalty_accounts where program_id = $1 and member_id = $2 for update",
    [program.id, facts.member_id],
  );
  const account = ar[0];
  if (!account) return { status: "not_enrolled" };

  const verdict = evaluateEligibility(
    toProgramConfig(program),
    { enrolledAt: account.enrolled_at, status: account.status },
    {
      attendanceStatus: facts.status,
      verified: facts.verified,
      occurredAt: facts.occurred_at,
      classStatus: facts.class_status,
      classTypeId: facts.class_type_id,
      locationId: facts.location_id,
      reservationStatus: facts.reservation_status,
      bookingChannel: facts.booking_channel,
      membershipType: facts.membership_type,
    },
  );
  if (!verdict.eligible) return { status: "ineligible", reasons: verdict.reasons };

  const before = account.lifetime_stamps;
  const base = program.stamps_per_class;
  const earn = await tx.query<{ id: string }>(
    `insert into loyalty_ledger (organization_id, account_id, member_id, entry_type, stamps, source_event_id,
                                 attendance_event_id, class_id, lifetime_after)
     values ($1, $2, $3, 'earn', $4, $5, $6, $7, $8)
     on conflict (organization_id, source_event_id) do nothing
     returning id`,
    [input.organizationId, account.id, account.member_id, base, `attendance:${input.attendanceEventId}`,
      input.attendanceEventId, facts.class_id, before + base],
  );
  if (earn.rows.length === 0) return { status: "duplicate" };

  // --- bonus from promotions the member was enrolled in at booking time -------------
  const bonus = await decideBonus(tx, {
    organizationId: input.organizationId,
    memberId: account.member_id,
    classId: facts.class_id,
    baseStamps: base,
    maxMultiplier: program.max_stamp_multiplier,
  });
  let lifetime = before + base;
  if (bonus.bonusStamps > 0 && bonus.promotionId) {
    const ins = await tx.query(
      `insert into loyalty_ledger (organization_id, account_id, member_id, entry_type, stamps, source_event_id,
                                   attendance_event_id, class_id, promotion_id, lifetime_after, reason)
       values ($1, $2, $3, 'bonus', $4, $5, $6, $7, $8, $9, $10)
       on conflict (organization_id, source_event_id) do nothing`,
      [input.organizationId, account.id, account.member_id, bonus.bonusStamps,
        `bonus:${input.attendanceEventId}`, input.attendanceEventId, facts.class_id, bonus.promotionId,
        before + base + bonus.bonusStamps, `promotion x${bonus.effectiveMultiplier}`],
    );
    if (ins.rowCount > 0) lifetime += bonus.bonusStamps;
  }

  await tx.query(
    `update loyalty_accounts set lifetime_stamps = $2,
            last_earned_at = greatest(coalesce(last_earned_at, $3), $3) where id = $1`,
    [account.id, lifetime, facts.occurred_at],
  );

  const rewardsIssued = await issueMilestoneRewards(tx, {
    program, account, before, after: lifetime, now,
  });

  return {
    status: "awarded",
    stamps: base,
    bonusStamps: lifetime - before - base,
    lifetime,
    rewardsIssued,
    promotionId: bonus.promotionId,
  };
}

async function decideBonus(
  tx: Queryable,
  i: { organizationId: string; memberId: string; classId: string; baseStamps: number; maxMultiplier: number },
) {
  const { rows } = await tx.query<{
    promotion_id: string;
    multiplier: number;
    starts_at: Date;
    per_member_cap: number | null;
    total_cap: number | null;
  }>(
    `select pe.promotion_id,
            (pe.terms_snapshot->>'multiplier')::int as multiplier,
            (pe.terms_snapshot->>'starts_at')::timestamptz as starts_at,
            (pe.terms_snapshot->>'max_bonus_stamps_per_member')::int as per_member_cap,
            (pe.terms_snapshot->>'max_bonus_stamps_total')::int as total_cap
       from promotion_enrollments pe
      where pe.organization_id = $1 and pe.member_id = $2 and pe.class_id = $3`,
    [i.organizationId, i.memberId, i.classId],
  );
  const candidates: PromotionCandidate[] = [];
  for (const r of rows) {
    // Serialise capped promotions so the total budget cannot be overshot concurrently.
    if (r.total_cap !== null) await tx.query("select id from promotions where id = $1 for update", [r.promotion_id]);
    const used = await tx.query<{ member_used: number; total_used: number }>(
      `select coalesce(sum(stamps) filter (where member_id = $2), 0)::int as member_used,
              coalesce(sum(stamps), 0)::int as total_used
         from loyalty_ledger where organization_id = $1 and promotion_id = $3 and entry_type = 'bonus'`,
      [i.organizationId, i.memberId, r.promotion_id],
    );
    const u = used.rows[0];
    candidates.push({
      promotionId: r.promotion_id,
      multiplier: r.multiplier,
      startsAt: r.starts_at,
      remainingForMember: r.per_member_cap === null ? null : r.per_member_cap - u.member_used,
      remainingTotal: r.total_cap === null ? null : r.total_cap - u.total_used,
    });
  }
  return resolveBonus(i.baseStamps, candidates, i.maxMultiplier);
}

// ---------------------------------------------------------------------------
// Reward issuance
// ---------------------------------------------------------------------------

export async function issueMilestoneRewards(
  tx: Queryable,
  i: { program: ProgramRow; account: AccountRow; before: number; after: number; now: Date },
): Promise<number> {
  const rules = await loadRules(tx, i.program.id);
  const crossed = crossedMilestones(i.before, i.after, i.program.cycle_length, rules.map(toMilestoneRule));
  return issueRewards(tx, i.account, rules, crossed, i.now);
}

async function issueRewards(
  tx: Queryable,
  account: AccountRow,
  rules: RuleRow[],
  crossed: { ruleId: string; cycleNumber: number }[],
  now: Date,
): Promise<number> {
  let issued = 0;
  for (const c of crossed) {
    const rule = rules.find((r) => r.id === c.ruleId)!;
    if (rule.inventory_remaining !== null) {
      // Lock the rule so check + issue + decrement are atomic across concurrent members.
      const inv = await tx.query<{ inventory_remaining: number | null }>(
        "select inventory_remaining from reward_rules where id = $1 for update", [rule.id]);
      if ((inv.rows[0]?.inventory_remaining ?? 0) <= 0) {
        await audit(tx, { organizationId: account.organization_id, actor: SYSTEM, action: "reward.inventory_exhausted",
          entityType: "reward_rule", entityId: rule.id, metadata: { account_id: account.id, cycle: c.cycleNumber } });
        continue; // reconcileAccountRewards issues it once stock is replenished
      }
    }
    const res = await tx.query<{ id: string }>(
      `insert into issued_rewards (organization_id, account_id, member_id, reward_rule_id, cycle_number, expires_at,
                                   redemption_code, fulfillment_cost_cents, retail_value_cents)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (account_id, reward_rule_id, cycle_number) do nothing
       returning id`,
      [account.organization_id, account.id, account.member_id, rule.id, c.cycleNumber,
        rule.expiration_days ? addDays(now, rule.expiration_days).toISOString() : null,
        randomCode(8), rule.fulfillment_cost_cents, rule.retail_value_cents],
    );
    if (res.rows[0]) {
      issued++;
      if (rule.inventory_remaining !== null)
        await tx.query("update reward_rules set inventory_remaining = inventory_remaining - 1 where id = $1", [rule.id]);
    }
  }
  return issued;
}

/**
 * Re-derives which milestones an account should hold from its lifetime stamps and
 * issues any that are missing (e.g. after restocking inventory). Never duplicates:
 * the (account, rule, cycle) key is unique, and voided/redeemed rows still occupy it.
 */
export async function reconcileAccountRewards(tx: Queryable, accountId: string, now = new Date()): Promise<number> {
  const { rows } = await tx.query<AccountRow>("select * from loyalty_accounts where id = $1 for update", [accountId]);
  const account = rows[0];
  if (!account) return 0;
  const prog = await tx.query<ProgramRow>(
    `select id, organization_id, name, cycle_length, stamps_per_class, historical_credit_enabled,
            historical_credit_cutoff::text as historical_credit_cutoff, max_stamp_multiplier, eligibility
       from loyalty_programs where id = $1`, [account.program_id]);
  const program = prog.rows[0];
  const rules = await loadRules(tx, program.id);
  const want = earnedMilestones(account.lifetime_stamps, program.cycle_length, rules.map(toMilestoneRule));
  return issueRewards(tx, account, rules, want, now);
}

// ---------------------------------------------------------------------------
// Batch processing (scheduler job: reconcile_loyalty)
// ---------------------------------------------------------------------------

export interface BatchResult {
  scanned: number;
  awarded: number;
  duplicates: number;
  ineligible: number;
  rewardsIssued: number;
  bonusStamps: number;
}

/**
 * Evaluates verified check-ins for enrolled members that have not been evaluated yet (or
 * whose attendance record changed since). Every outcome, including "ineligible", is
 * recorded in loyalty_event_evaluations so an event is never rescanned until it changes.
 * Bounded (`limit`) and resumable: each event is its own transaction and the unique
 * source-event key makes a crashed/restarted batch harmless.
 */
export async function processPendingAttendance(
  db: Database,
  input: { organizationId: string; limit?: number; now?: Date },
): Promise<BatchResult> {
  const limit = input.limit ?? 500;
  // updated_at is carried as TEXT: a JS Date would truncate Postgres' microseconds and make
  // every evaluation look stale on the next run.
  const pending = await db.query<{ id: string; version: string }>(
    `select ae.id, ae.updated_at::text as version
       from attendance_events ae
       join loyalty_accounts la on la.member_id = ae.member_id and la.organization_id = ae.organization_id
       join loyalty_programs lp on lp.id = la.program_id and lp.status = 'active'
       left join loyalty_event_evaluations ev on ev.attendance_event_id = ae.id
      where ae.organization_id = $1 and ae.status = 'checked_in' and ae.verified
        and (ev.id is null or ev.event_version < ae.updated_at)
      order by ae.occurred_at, ae.id
      limit $2`,
    [input.organizationId, limit],
  );
  const out: BatchResult = { scanned: pending.rows.length, awarded: 0, duplicates: 0, ineligible: 0, rewardsIssued: 0, bonusStamps: 0 };
  for (const row of pending.rows) {
    const r = await db.transaction(async (tx) => {
      const res = await processAttendanceEvent(tx, { organizationId: input.organizationId, attendanceEventId: row.id, now: input.now });
      await tx.query(
        `insert into loyalty_event_evaluations (organization_id, attendance_event_id, outcome, reasons, event_version)
         values ($1, $2, $3, $4::text[], $5::timestamptz)
         on conflict (attendance_event_id) do update
           set outcome = excluded.outcome, reasons = excluded.reasons,
               event_version = excluded.event_version, evaluated_at = now()`,
        [input.organizationId, row.id, res.status, res.status === "ineligible" ? res.reasons : [], row.version],
      );
      return res;
    });
    if (r.status === "awarded") {
      out.awarded++;
      out.rewardsIssued += r.rewardsIssued;
      out.bonusStamps += r.bonusStamps;
    } else if (r.status === "duplicate") out.duplicates++;
    else out.ineligible++;
  }
  return out;
}

/** Forces re-evaluation of previously ineligible events, e.g. after program rules change. */
export async function requeueIneligibleEvaluations(tx: Queryable, organizationId: string): Promise<number> {
  const res = await tx.query(
    "delete from loyalty_event_evaluations where organization_id = $1 and outcome in ('ineligible', 'no_program', 'not_enrolled')",
    [organizationId],
  );
  return res.rowCount;
}

// ---------------------------------------------------------------------------
// Corrections: compensating, append-only
// ---------------------------------------------------------------------------

export class LoyaltyError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/** Voids still-available rewards whose threshold is no longer covered by the lifetime total. */
async function voidUnearnedRewards(tx: Queryable, account: AccountRow, program: ProgramRow, lifetime: number): Promise<number> {
  const rules = await loadRules(tx, program.id);
  const earned = new Set(
    earnedMilestones(lifetime, program.cycle_length, rules.map(toMilestoneRule)).map((m) => `${m.ruleId}:${m.cycleNumber}`),
  );
  const { rows } = await tx.query<{ id: string; reward_rule_id: string; cycle_number: number }>(
    "select id, reward_rule_id, cycle_number from issued_rewards where account_id = $1 and status = 'available'",
    [account.id],
  );
  let voided = 0;
  for (const r of rows) {
    if (!earned.has(`${r.reward_rule_id}:${r.cycle_number}`)) {
      await tx.query(
        "update issued_rewards set status = 'voided', void_reason = 'stamps reversed' where id = $1 and status = 'available'",
        [r.id],
      );
      voided++;
    }
  }
  return voided;
}

/**
 * Posts a staff adjustment as a new ledger entry (never edits history). A negative
 * adjustment cannot take the lifetime below zero.
 */
export async function postAdjustment(
  tx: Queryable,
  input: { organizationId: string; accountId: string; stampsDelta: number; reason: string; staffUserId: string; now?: Date },
): Promise<{ lifetime: number; rewardsIssued: number; rewardsVoided: number }> {
  if (!Number.isInteger(input.stampsDelta) || input.stampsDelta === 0) throw new LoyaltyError("invalid_delta", "Adjustment must be a non-zero integer");
  if (input.reason.trim().length < 3) throw new LoyaltyError("reason_required", "A reason is required");
  const { rows } = await tx.query<AccountRow>(
    "select * from loyalty_accounts where id = $1 and organization_id = $2 for update",
    [input.accountId, input.organizationId],
  );
  const account = rows[0];
  if (!account) throw new LoyaltyError("account_not_found", "Loyalty account not found");
  const after = account.lifetime_stamps + input.stampsDelta;
  if (after < 0) throw new LoyaltyError("negative_balance", "Adjustment would make the stamp total negative");

  const entry = await tx.query<{ id: string }>(
    `insert into loyalty_ledger (organization_id, account_id, member_id, entry_type, stamps, source_event_id, lifetime_after, reason, created_by)
     values ($1,$2,$3,'adjustment',$4,$5,$6,$7,$8) returning id`,
    [input.organizationId, account.id, account.member_id, input.stampsDelta,
      `adjustment:${crypto.randomUUID()}`, after, input.reason, input.staffUserId],
  );
  await tx.query(
    `insert into staff_adjustments (organization_id, account_id, member_id, staff_user_id, stamps_delta, reason, ledger_entry_id)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [input.organizationId, account.id, account.member_id, input.staffUserId, input.stampsDelta, input.reason, entry.rows[0].id],
  );
  await tx.query("update loyalty_accounts set lifetime_stamps = $2 where id = $1", [account.id, after]);

  const prog = await tx.query<ProgramRow>(
    `select id, organization_id, name, cycle_length, stamps_per_class, historical_credit_enabled,
            historical_credit_cutoff::text as historical_credit_cutoff, max_stamp_multiplier, eligibility
       from loyalty_programs where id = $1`, [account.program_id]);
  const program = prog.rows[0];
  let rewardsIssued = 0;
  let rewardsVoided = 0;
  if (input.stampsDelta > 0) {
    rewardsIssued = await issueMilestoneRewards(tx, { program, account, before: account.lifetime_stamps, after, now: input.now ?? new Date() });
  } else {
    rewardsVoided = await voidUnearnedRewards(tx, account, program, after);
  }
  await audit(tx, { organizationId: input.organizationId, actor: { kind: "staff", userId: input.staffUserId },
    action: "loyalty.adjustment", entityType: "loyalty_account", entityId: account.id,
    metadata: { delta: input.stampsDelta, rewards_issued: rewardsIssued, rewards_voided: rewardsVoided } });
  return { lifetime: after, rewardsIssued, rewardsVoided };
}

/**
 * Compensates a specific earlier ledger entry with an equal and opposite entry.
 * A given entry can be reversed at most once (unique index on reverses_entry_id).
 */
export async function reverseLedgerEntry(
  tx: Queryable,
  input: { organizationId: string; entryId: string; reason: string; staffUserId: string },
): Promise<{ lifetime: number; rewardsVoided: number }> {
  const { rows: er } = await tx.query<{ id: string; account_id: string; member_id: string; stamps: number; entry_type: string }>(
    "select id, account_id, member_id, stamps, entry_type from loyalty_ledger where id = $1 and organization_id = $2",
    [input.entryId, input.organizationId],
  );
  const entry = er[0];
  if (!entry) throw new LoyaltyError("entry_not_found", "Ledger entry not found");
  if (entry.entry_type === "reversal") throw new LoyaltyError("cannot_reverse_reversal", "A reversal cannot itself be reversed");

  const { rows } = await tx.query<AccountRow>("select * from loyalty_accounts where id = $1 for update", [entry.account_id]);
  const account = rows[0];
  const after = account.lifetime_stamps - entry.stamps;
  if (after < 0) throw new LoyaltyError("negative_balance", "Reversal would make the stamp total negative");

  const ins = await tx.query(
    `insert into loyalty_ledger (organization_id, account_id, member_id, entry_type, stamps, source_event_id, reverses_entry_id, lifetime_after, reason, created_by)
     values ($1,$2,$3,'reversal',$4,$5,$6,$7,$8,$9)
     on conflict (organization_id, source_event_id) do nothing`,
    [input.organizationId, account.id, account.member_id, -entry.stamps, `reversal:${entry.id}`, entry.id, after, input.reason, input.staffUserId],
  );
  if (ins.rowCount === 0) throw new LoyaltyError("already_reversed", "This entry has already been reversed");
  await tx.query("update loyalty_accounts set lifetime_stamps = $2 where id = $1", [account.id, after]);

  const prog = await tx.query<ProgramRow>(
    `select id, organization_id, name, cycle_length, stamps_per_class, historical_credit_enabled,
            historical_credit_cutoff::text as historical_credit_cutoff, max_stamp_multiplier, eligibility
       from loyalty_programs where id = $1`, [account.program_id]);
  const rewardsVoided = entry.stamps > 0 ? await voidUnearnedRewards(tx, account, prog.rows[0], after) : 0;
  await audit(tx, { organizationId: input.organizationId, actor: { kind: "staff", userId: input.staffUserId },
    action: "loyalty.reversal", entityType: "loyalty_ledger", entityId: entry.id, metadata: { rewards_voided: rewardsVoided } });
  return { lifetime: after, rewardsVoided };
}

/** Verifies cached balances against the append-only ledger. Used by the reconcile job. */
export async function findLedgerDrift(tx: Queryable, organizationId: string) {
  const { rows } = await tx.query<{ account_id: string; cached: number; ledger: number }>(
    `select a.id as account_id, a.lifetime_stamps as cached, coalesce(sum(l.stamps), 0)::int as ledger
       from loyalty_accounts a left join loyalty_ledger l on l.account_id = a.id
      where a.organization_id = $1 group by a.id, a.lifetime_stamps
     having a.lifetime_stamps <> coalesce(sum(l.stamps), 0)`,
    [organizationId],
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Redemption
// ---------------------------------------------------------------------------

const REDEEM_PURPOSE = "reward-redeem";
export const REDEEM_TOKEN_TTL_SECONDS = 15 * 60;

/** Signed, expiring token embedded in the member's QR code. */
export function createRedemptionToken(issuedRewardId: string, organizationId: string, now = new Date()): string {
  return signToken({ rid: issuedRewardId, org: organizationId }, REDEEM_PURPOSE, REDEEM_TOKEN_TTL_SECONDS, now);
}

export type RedeemError =
  | "invalid_token" | "token_expired" | "not_found" | "already_redeemed" | "expired"
  | "voided" | "wrong_location" | "forbidden";

export interface RewardLookup {
  issuedRewardId: string;
  status: string;
  memberId: string;
  memberFirstName: string;
  rewardName: string;
  rewardType: string;
  requiresStaffFulfillment: boolean;
  expiresAt: Date | null;
}

type RedeemRef = { token: string } | { code: string };

async function resolveRef(tx: Queryable, orgId: string, ref: RedeemRef, now: Date):
  Promise<{ ok: true; id: string } | { ok: false; error: RedeemError }> {
  if ("token" in ref) {
    const v = verifyToken<{ rid: string; org: string }>(ref.token, REDEEM_PURPOSE, now);
    if (!v.ok) return { ok: false, error: v.reason === "expired" ? "token_expired" : "invalid_token" };
    if (v.payload.org !== orgId) return { ok: false, error: "not_found" };
    return { ok: true, id: v.payload.rid };
  }
  const code = normalizeRedemptionCode(ref.code);
  if (code.length < 6) return { ok: false, error: "not_found" };
  const { rows } = await tx.query<{ id: string }>(
    "select id from issued_rewards where organization_id = $1 and redemption_code = $2", [orgId, code]);
  return rows[0] ? { ok: true, id: rows[0].id } : { ok: false, error: "not_found" };
}

/** Read-only validation shown to staff before they confirm redemption. */
export async function lookupReward(
  db: Database, actor: Actor, input: { organizationId: string } & RedeemRef & { now?: Date },
): Promise<{ ok: true; reward: RewardLookup } | { ok: false; error: RedeemError }> {
  const now = input.now ?? new Date();
  return withActor(db, actor, async (tx) => {
    const ref = await resolveRef(tx, input.organizationId, input, now);
    if (!ref.ok) return ref;
    const { rows } = await tx.query<{
      id: string; status: string; member_id: string; first_name: string; name: string; reward_type: string;
      requires_staff_fulfillment: boolean; expires_at: Date | null;
    }>(
      `select ir.id, ir.status, ir.member_id, m.first_name, rr.name, rr.reward_type, rr.requires_staff_fulfillment, ir.expires_at
         from issued_rewards ir join reward_rules rr on rr.id = ir.reward_rule_id join members m on m.id = ir.member_id
        where ir.id = $1 and ir.organization_id = $2`, [ref.id, input.organizationId]);
    const r = rows[0];
    if (!r) return { ok: false, error: "not_found" };
    return { ok: true, reward: { issuedRewardId: r.id, status: r.status, memberId: r.member_id, memberFirstName: r.first_name,
      rewardName: r.name, rewardType: r.reward_type, requiresStaffFulfillment: r.requires_staff_fulfillment, expiresAt: r.expires_at } };
  });
}

export type RedeemOutcome =
  | { ok: true; redemptionId: string; rewardName: string; fulfillmentTaskId: string | null; fulfillmentCostCents: number }
  | { ok: false; error: RedeemError };

/**
 * Redeems a reward exactly once. The status flip is a single conditional UPDATE
 * (`... where status = 'available' returning`), so when two staff devices submit
 * the same reward simultaneously exactly one wins; the other gets `already_redeemed`.
 * A UNIQUE constraint on reward_redemptions.issued_reward_id is the second line of defence.
 */
export async function redeemReward(
  db: Database,
  actor: Extract<Actor, { kind: "staff" }>,
  input: { organizationId: string; locationId: string; notes?: string; now?: Date } & RedeemRef,
): Promise<RedeemOutcome> {
  const now = input.now ?? new Date();
  const method = "token" in input ? "qr" : "code";
  try {
    return await withActor(db, actor, async (tx): Promise<RedeemOutcome> => {
      const ref = await resolveRef(tx, input.organizationId, input, now);
      if (!ref.ok) return ref;

      const { rows: pre } = await tx.query<{
        status: string; expires_at: Date | null; applicable: string[] | null; name: string;
        requires_fulfillment: boolean; reward_type: string; member_id: string;
      }>(
        `select ir.status, ir.expires_at, rr.applicable_location_ids as applicable, rr.name,
                rr.requires_staff_fulfillment as requires_fulfillment, rr.reward_type, ir.member_id
           from issued_rewards ir join reward_rules rr on rr.id = ir.reward_rule_id
          where ir.id = $1 and ir.organization_id = $2`, [ref.id, input.organizationId]);
      const p = pre[0];
      if (!p) return { ok: false, error: "not_found" };
      if (p.applicable && !p.applicable.includes(input.locationId)) return { ok: false, error: "wrong_location" };

      // The race-free step: only one concurrent caller can transition available -> redeemed.
      const upd = await tx.query<{ id: string; fulfillment_cost_cents: number; reward_rule_id: string; member_id: string }>(
        `update issued_rewards set status = 'redeemed'
          where id = $1 and organization_id = $2 and status = 'available'
            and (expires_at is null or expires_at > $3)
          returning id, fulfillment_cost_cents, reward_rule_id, member_id`,
        [ref.id, input.organizationId, now.toISOString()]);
      if (upd.rows.length === 0) {
        // Classify from a FRESH read: `p` was read before a concurrent winner may have committed,
        // so its status can be stale (the loser's UPDATE waited on the winner's row lock).
        const { rows: cur } = await tx.query<{ status: string; expires_at: Date | null }>(
          "select status, expires_at from issued_rewards where id = $1 and organization_id = $2", [ref.id, input.organizationId]);
        const c = cur[0] ?? p;
        const why = c.status === "redeemed" ? "already_redeemed" : c.status === "voided" ? "voided"
          : c.status === "expired" || (c.expires_at && c.expires_at <= now) ? "expired" : "forbidden";
        return { ok: false, error: why };
      }
      const row = upd.rows[0];
      const red = await tx.query<{ id: string }>(
        `insert into reward_redemptions (organization_id, issued_reward_id, member_id, reward_rule_id, location_id,
                                         staff_user_id, method, redeemed_at, fulfillment_cost_cents, notes)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [input.organizationId, row.id, row.member_id, row.reward_rule_id, input.locationId, actor.userId, method,
          now.toISOString(), row.fulfillment_cost_cents, input.notes ?? null]);

      // Class / package rewards: create a staff task. We never claim an Arketa credit was delivered.
      let taskId: string | null = null;
      if (p.requires_fulfillment) {
        const t = await tx.query<{ id: string }>(
          `insert into fulfillment_tasks (organization_id, issued_reward_id, member_id, task_type, instructions)
           values ($1,$2,$3,$4,$5) returning id`,
          [input.organizationId, row.id, row.member_id,
            p.reward_type === "guest_pass" ? "grant_guest_pass" : "grant_class_credit",
            `Grant "${p.name}" to this member in Arketa, then mark this task done. Not delivered automatically.`]);
        taskId = t.rows[0].id;
      }
      await audit(tx, { organizationId: input.organizationId, actor, action: "reward.redeemed",
        entityType: "issued_reward", entityId: row.id,
        metadata: { location_id: input.locationId, method, fulfillment_task: taskId } });
      return { ok: true, redemptionId: red.rows[0].id, rewardName: p.name, fulfillmentTaskId: taskId,
        fulfillmentCostCents: row.fulfillment_cost_cents };
    });
  } catch (err) {
    // RLS denial (e.g. studio the staff member is not assigned to) or a unique-violation backstop.
    const code = (err as { code?: string }).code;
    if (code === "42501") return { ok: false, error: "forbidden" };
    if (code === "23505") return { ok: false, error: "already_redeemed" };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Member card view model
// ---------------------------------------------------------------------------

export interface MemberCard {
  accountId: string;
  accountCode: string;
  programName: string;
  cycleLength: number;
  lifetimeStamps: number;
  currentCycle: number;
  currentCycleStamps: number;
  completedCycles: number;
  milestones: { ruleId: string; name: string; stamps: number; rewardType: string; reached: boolean; status: "redeemed" | "available" | "locked" | "expired" | "voided" }[];
  nextReward: { name: string; stampsAway: number } | null;
  availableRewards: { id: string; name: string; rewardType: string; expiresAt: Date | null; redemptionCode: string }[];
  redeemedRewards: { id: string; name: string; redeemedAt: Date }[];
}

export async function getMemberCard(tx: Queryable, memberId: string): Promise<MemberCard | null> {
  const { rows } = await tx.query<AccountRow & { program_name: string; cycle_length: number }>(
    `select a.*, p.name as program_name, p.cycle_length
       from loyalty_accounts a join loyalty_programs p on p.id = a.program_id
      where a.member_id = $1 and a.status <> 'closed' and p.status = 'active'`, [memberId]);
  const a = rows[0];
  if (!a) return null;
  const rules = await loadRules(tx, a.program_id);
  const state = cycleState(a.lifetime_stamps, a.cycle_length);
  const issued = await tx.query<{ id: string; reward_rule_id: string; cycle_number: number; status: string; expires_at: Date | null; redemption_code: string }>(
    "select id, reward_rule_id, cycle_number, status, expires_at, redemption_code from issued_rewards where account_id = $1", [a.id]);
  const nm = nextMilestone(a.lifetime_stamps, a.cycle_length, rules.map(toMilestoneRule));
  const nextRule = nm ? rules.find((r) => r.id === nm.ruleId) : null;

  // Show the milestones of the card currently being stamped.
  const currentCycleNumber = state.currentCycle;
  const milestones = rules.map((r) => {
    const rewardHere = issued.rows.find((x) => x.reward_rule_id === r.id && x.cycle_number === currentCycleNumber);
    const reached = state.currentCycleStamps >= r.milestone_stamps;
    const status: MemberCard["milestones"][number]["status"] = rewardHere
      ? (rewardHere.status as "redeemed" | "available" | "expired" | "voided") : "locked";
    return { ruleId: r.id, name: r.name, stamps: r.milestone_stamps, rewardType: r.reward_type, reached, status };
  });

  const ruleName = new Map(rules.map((r) => [r.id, r.name] as const));
  const names = await tx.query<{ id: string; name: string }>(
    "select id, name from reward_rules where id = any($1::uuid[])", [issued.rows.map((x) => x.reward_rule_id)]);
  for (const n of names.rows) ruleName.set(n.id, n.name);
  const redemptions = await tx.query<{ issued_reward_id: string; redeemed_at: Date }>(
    "select issued_reward_id, redeemed_at from reward_redemptions where member_id = $1 order by redeemed_at desc", [memberId]);
  const redeemedAt = new Map(redemptions.rows.map((r) => [r.issued_reward_id, r.redeemed_at] as const));

  return {
    accountId: a.id, accountCode: a.account_code, programName: a.program_name, cycleLength: a.cycle_length,
    lifetimeStamps: a.lifetime_stamps, currentCycle: state.currentCycle, currentCycleStamps: state.currentCycleStamps,
    completedCycles: state.completedCycles, milestones,
    nextReward: nm && nextRule ? { name: nextRule.name, stampsAway: nm.stampsAway } : null,
    availableRewards: issued.rows.filter((x) => x.status === "available").map((x) => ({
      id: x.id, name: ruleName.get(x.reward_rule_id) ?? "Reward", rewardType: "", expiresAt: x.expires_at, redemptionCode: x.redemption_code })),
    redeemedRewards: issued.rows.filter((x) => x.status === "redeemed").map((x) => ({
      id: x.id, name: ruleName.get(x.reward_rule_id) ?? "Reward", redeemedAt: redeemedAt.get(x.id) ?? new Date(0) })),
  };
}
