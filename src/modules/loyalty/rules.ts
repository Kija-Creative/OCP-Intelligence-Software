/**
 * Pure loyalty rules: no I/O, fully unit-testable. The transactional service in
 * service.ts applies these decisions using row locks and unique constraints.
 */

export interface ProgramEligibility {
  membership_types?: string[];
  class_type_ids?: string[];
  location_ids?: string[];
  booking_channels?: string[];
}

export interface ProgramConfig {
  id: string;
  cycleLength: number;
  stampsPerClass: number;
  historicalCreditEnabled: boolean;
  historicalCreditCutoff: string | null; // yyyy-mm-dd
  maxStampMultiplier: number;
  eligibility: ProgramEligibility;
}

export interface AttendanceFacts {
  attendanceStatus: "checked_in" | "no_show";
  verified: boolean;
  occurredAt: Date;
  classStatus: "scheduled" | "canceled" | "completed";
  classTypeId: string | null;
  locationId: string;
  /** null when the attendance event is not linked to a reservation record */
  reservationStatus: "confirmed" | "canceled" | "late_canceled" | "waitlisted" | null;
  bookingChannel: string | null;
  /** What the member paid with for this class, or their current membership type. */
  membershipType: string | null;
}

export interface AccountFacts {
  enrolledAt: Date;
  status: "active" | "suspended" | "closed";
}

export type IneligibleReason =
  | "account_not_active"
  | "not_checked_in"
  | "not_verified"
  | "class_canceled"
  | "reservation_not_confirmed"
  | "before_enrollment"
  | "membership_type_excluded"
  | "class_type_excluded"
  | "location_excluded"
  | "channel_excluded";

export interface EligibilityResult {
  eligible: boolean;
  reasons: IneligibleReason[];
}

/**
 * A stamp is earned only by a VERIFIED, checked-in attendance at a class that took
 * place, from a confirmed reservation. Booked-only, canceled, waitlisted and no-show
 * records never qualify. Stamps accrue from enrolment forward unless the administrator
 * has enabled historical credit with a fixed cutoff.
 */
export function evaluateEligibility(
  program: ProgramConfig,
  account: AccountFacts,
  f: AttendanceFacts,
): EligibilityResult {
  const reasons: IneligibleReason[] = [];
  if (account.status !== "active") reasons.push("account_not_active");
  if (f.attendanceStatus !== "checked_in") reasons.push("not_checked_in");
  if (!f.verified) reasons.push("not_verified");
  if (f.classStatus === "canceled") reasons.push("class_canceled");
  if (f.reservationStatus !== null && f.reservationStatus !== "confirmed") reasons.push("reservation_not_confirmed");

  const earliest = earliestQualifyingTime(program, account);
  if (f.occurredAt < earliest) reasons.push("before_enrollment");

  const e = program.eligibility;
  if (e.membership_types?.length && (!f.membershipType || !e.membership_types.includes(f.membershipType)))
    reasons.push("membership_type_excluded");
  if (e.class_type_ids?.length && (!f.classTypeId || !e.class_type_ids.includes(f.classTypeId)))
    reasons.push("class_type_excluded");
  if (e.location_ids?.length && !e.location_ids.includes(f.locationId)) reasons.push("location_excluded");
  if (e.booking_channels?.length && (!f.bookingChannel || !e.booking_channels.includes(f.bookingChannel)))
    reasons.push("channel_excluded");

  return { eligible: reasons.length === 0, reasons };
}

export function earliestQualifyingTime(program: ProgramConfig, account: AccountFacts): Date {
  if (program.historicalCreditEnabled && program.historicalCreditCutoff) {
    const cutoff = new Date(`${program.historicalCreditCutoff}T00:00:00Z`);
    return cutoff < account.enrolledAt ? cutoff : account.enrolledAt;
  }
  return account.enrolledAt;
}

// ---------------------------------------------------------------------------
// Card cycles and milestones
// ---------------------------------------------------------------------------

export interface CycleState {
  /** Full cards completed so far. */
  completedCycles: number;
  /** 1-based number of the card currently being stamped. */
  currentCycle: number;
  /** Stamps on the current card (0 when a fresh card has just started). */
  currentCycleStamps: number;
}

/** The next card starts automatically the moment the current one is full. */
export function cycleState(lifetimeStamps: number, cycleLength: number): CycleState {
  const completedCycles = Math.floor(lifetimeStamps / cycleLength);
  return {
    completedCycles,
    currentCycle: completedCycles + 1,
    currentCycleStamps: lifetimeStamps % cycleLength,
  };
}

export interface MilestoneRule {
  id: string;
  milestoneStamps: number;
  repeatEachCycle: boolean;
}

export interface CrossedMilestone {
  ruleId: string;
  cycleNumber: number;
  /** Lifetime stamp count at which this reward unlocks. */
  threshold: number;
}

/** Cumulative lifetime threshold for `rule` in card `cycle` (1-based). */
export const milestoneThreshold = (rule: MilestoneRule, cycle: number, cycleLength: number) =>
  (cycle - 1) * cycleLength + rule.milestoneStamps;

/**
 * Every milestone whose threshold lies in (before, after]. A single double-stamp
 * entry can cross several milestones (even across a cycle boundary); each is
 * returned exactly once, in ascending threshold order.
 */
export function crossedMilestones(
  before: number,
  after: number,
  cycleLength: number,
  rules: readonly MilestoneRule[],
): CrossedMilestone[] {
  if (after <= before) return [];
  const out: CrossedMilestone[] = [];
  const maxCycle = Math.floor((after - 1) / cycleLength) + 1;
  for (const rule of rules) {
    if (rule.milestoneStamps > cycleLength) continue; // misconfigured: unreachable within one card
    const lastCycle = rule.repeatEachCycle ? maxCycle : 1;
    for (let cycle = 1; cycle <= lastCycle; cycle++) {
      const threshold = milestoneThreshold(rule, cycle, cycleLength);
      if (threshold > before && threshold <= after) out.push({ ruleId: rule.id, cycleNumber: cycle, threshold });
    }
  }
  return out.sort((a, b) => a.threshold - b.threshold || a.ruleId.localeCompare(b.ruleId));
}

/** All milestones that should exist for a given lifetime (used by reconciliation). */
export const earnedMilestones = (lifetime: number, cycleLength: number, rules: readonly MilestoneRule[]) =>
  crossedMilestones(0, lifetime, cycleLength, rules);

export interface NextMilestone {
  ruleId: string;
  stampsAway: number;
  cycleNumber: number;
  threshold: number;
}

export function nextMilestone(
  lifetime: number,
  cycleLength: number,
  rules: readonly MilestoneRule[],
): NextMilestone | null {
  let best: NextMilestone | null = null;
  const cyc = Math.floor(lifetime / cycleLength) + 1;
  for (const rule of rules) {
    if (rule.milestoneStamps > cycleLength) continue;
    for (const cycle of [cyc, cyc + 1]) {
      if (!rule.repeatEachCycle && cycle > 1) continue;
      const threshold = milestoneThreshold(rule, cycle, cycleLength);
      if (threshold > lifetime && (!best || threshold < best.threshold)) {
        best = { ruleId: rule.id, stampsAway: threshold - lifetime, cycleNumber: cycle, threshold };
      }
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Bonus (double-stamp) promotions
// ---------------------------------------------------------------------------

export interface PromotionCandidate {
  promotionId: string;
  multiplier: number;
  /** Remaining bonus stamps this member may still earn from the promotion (null = uncapped). */
  remainingForMember: number | null;
  /** Remaining bonus stamps across all members (null = uncapped). */
  remainingTotal: number | null;
  startsAt: Date;
}

export interface BonusDecision {
  promotionId: string | null;
  bonusStamps: number;
  effectiveMultiplier: number;
  /** Candidates that matched but were not applied (stacking prevented / caps). */
  notes: string[];
}

/**
 * Overlapping promotions NEVER stack multiplicatively or additively: exactly one
 * promotion applies (highest multiplier, earliest start on ties), and the effective
 * multiplier is clamped to the program ceiling. Caps are honoured, never exceeded.
 */
export function resolveBonus(
  baseStamps: number,
  candidates: readonly PromotionCandidate[],
  maxMultiplier: number,
): BonusDecision {
  const notes: string[] = [];
  const usable = candidates.filter((c) => {
    if (c.remainingForMember !== null && c.remainingForMember <= 0) {
      notes.push(`${c.promotionId}: member bonus cap reached`);
      return false;
    }
    if (c.remainingTotal !== null && c.remainingTotal <= 0) {
      notes.push(`${c.promotionId}: promotion bonus budget exhausted`);
      return false;
    }
    return c.multiplier > 1;
  });
  if (usable.length === 0) return { promotionId: null, bonusStamps: 0, effectiveMultiplier: 1, notes };

  const best = usable
    .slice()
    .sort((a, b) => b.multiplier - a.multiplier || a.startsAt.getTime() - b.startsAt.getTime())[0];
  for (const c of usable) if (c !== best) notes.push(`${c.promotionId}: not applied (promotions do not stack)`);

  const effective = Math.min(best.multiplier, Math.max(1, maxMultiplier));
  let bonus = baseStamps * (effective - 1);
  if (best.remainingForMember !== null) bonus = Math.min(bonus, best.remainingForMember);
  if (best.remainingTotal !== null) bonus = Math.min(bonus, best.remainingTotal);
  return {
    promotionId: bonus > 0 ? best.promotionId : null,
    bonusStamps: Math.max(0, bonus),
    effectiveMultiplier: effective,
    notes,
  };
}

/** Normalises a hand-typed redemption code ("k7m 2-xq9" -> "K7M2XQ9"). */
export const normalizeRedemptionCode = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
