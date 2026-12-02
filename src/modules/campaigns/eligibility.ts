import type { MessagingConfig } from "@/config/defaults";
import { localParts } from "@/lib/time";
import { evaluateSendPolicy, type Channel, type ConsentStatus } from "@/modules/notifications/policy";

/**
 * Pure recipient eligibility. Every excluded member carries explicit reasons so staff can
 * see WHY someone was left out ("recipient eligibility explanation").
 */

export type ExclusionReason =
  | "admin_excluded"
  | "membership_unverified"
  | "membership_frozen"
  | "membership_inactive"
  | "no_credits"
  | "upcoming_booking"
  | "already_booked_target"
  | "canceled_this_class"
  | "schedule_conflict"
  | "no_time_left"
  | "no_contact_address"
  | "no_promotional_consent"
  | "suppressed"
  | "recently_contacted"
  | "frequency_limit"
  | "claimed_by_other_campaign"
  | "no_suitable_class"
  | "below_ranking_cutoff"
  | "trigger_not_met";

export interface MemberContext {
  memberId: string;
  firstName: string;
  email: string | null;
  phone: string | null;
  excluded: boolean;
  preferredLocationId: string | null;
  membership: { type: string; status: string; creditsRemaining: number | null } | null;
  profile: {
    lastAttendedAt: Date | null;
    preferredHours: number[];
    preferredWeekdays: number[];
    preferredInstructorIds: string[];
    preferredLocationId: string | null;
    upcomingBookings: number;
    attended28d: number;
  } | null;
  /** Latest risk classification, if evaluated. */
  riskClass: string | null;
  daysSinceLast: number | null;
  consent: Partial<Record<Channel, ConsentStatus>>;
  suppressed: Partial<Record<Channel, boolean>>;
  /** Promotional notifications already sent or queued to this member. */
  recentPromotional: Date[];
  /** Another live campaign has already claimed this member. */
  claimedByOtherCampaign: boolean;
}

export interface TargetClass {
  classId: string;
  locationId: string;
  startsAt: Date;
  instructorId: string | null;
  hasReservation: (memberId: string) => boolean;
  /** Freed-spot offers: the people who canceled this class are never invited back into it for a bonus. */
  hasCanceled?: (memberId: string) => boolean;
  /** Freed-spot offers: the member is already booked into another class that overlaps this one. */
  hasConflict?: (memberId: string) => boolean;
}

export interface EvalRules {
  channels: Channel[];
  /** quiet-class / vacancy promotions require the member to be able to book; win-back does not. */
  requireBookable: boolean;
  target?: TargetClass;
  /** win-back: skip members who already have something booked. */
  excludeUpcomingBookings: boolean;
}

export interface Evaluation {
  eligible: boolean;
  channel: Channel | null;
  reasons: ExclusionReason[];
  relevance: number;
  signals: string[];
}

export function contactAddress(ctx: MemberContext, channel: Channel): string | null {
  if (channel === "email") return ctx.email;
  if (channel === "sms") return ctx.phone;
  return ctx.memberId; // in-app / wallet are addressed by member
}

export function evaluateRecipient(
  ctx: MemberContext, rules: EvalRules, now: Date, tz: string,
  cfg: Pick<MessagingConfig, "quietHours" | "promotionalMaxPer24h" | "promotionalMaxPer7d" | "contactCooldownHours">,
): Evaluation {
  const reasons: ExclusionReason[] = [];
  const signals: string[] = [];
  let relevance = 0;

  if (ctx.excluded) reasons.push("admin_excluded");

  // --- membership: only reliably known state counts; unknown => unverified => excluded
  const m = ctx.membership;
  if (!m) reasons.push("membership_unverified");
  else {
    if (m.status === "frozen") reasons.push("membership_frozen");
    if (rules.requireBookable) {
      const lapsed = ["canceled", "expired", "none"].includes(m.status);
      if (lapsed && m.type !== "drop_in") reasons.push("membership_inactive");
      if (!lapsed && (m.type === "class_pack" || m.type === "intro_offer") && m.creditsRemaining === 0) reasons.push("no_credits");
    }
  }

  if (rules.excludeUpcomingBookings && (ctx.profile?.upcomingBookings ?? 0) > 0) reasons.push("upcoming_booking");
  if (rules.target?.hasReservation(ctx.memberId)) reasons.push("already_booked_target");
  if (rules.target?.hasCanceled?.(ctx.memberId)) reasons.push("canceled_this_class");
  if (rules.target?.hasConflict?.(ctx.memberId)) reasons.push("schedule_conflict");
  if (ctx.claimedByOtherCampaign) reasons.push("claimed_by_other_campaign");

  // --- channel: first channel with an address, explicit promotional opt-in and no suppression
  let channel: Channel | null = null;
  let sawAddress = false;
  let sawConsent = false;
  for (const c of rules.channels) {
    const addr = contactAddress(ctx, c);
    if (!addr) continue;
    sawAddress = true;
    if (ctx.consent[c] !== "opted_in") continue;
    sawConsent = true;
    if (ctx.suppressed[c]) continue;
    channel = c;
    break;
  }
  if (!channel) {
    if (!sawAddress) reasons.push("no_contact_address");
    else if (!sawConsent) reasons.push("no_promotional_consent");
    else reasons.push("suppressed");
  } else {
    const policy = evaluateSendPolicy({
      channel, kind: "promotional", hasAddress: true, consent: "opted_in", suppressed: false,
      recentPromotional: ctx.recentPromotional, now, tz, cfg,
    });
    if (policy.reasons.includes("contact_cooldown")) reasons.push("recently_contacted");
    if (policy.reasons.includes("frequency_24h") || policy.reasons.includes("frequency_7d")) reasons.push("frequency_limit");
  }

  // --- relevance (explainable ranking signals)
  if (rules.target) {
    const t = rules.target;
    const p = localParts(t.startsAt, tz);
    const prefLoc = ctx.preferredLocationId ?? ctx.profile?.preferredLocationId;
    if (prefLoc === t.locationId) { relevance += 3; signals.push("preferred studio"); }
    if (ctx.profile?.preferredHours.includes(p.hour)) { relevance += 2; signals.push("usually attends at this hour"); }
    if (ctx.profile?.preferredWeekdays.includes(p.weekday)) { relevance += 1; signals.push("usually attends on this weekday"); }
    if (t.instructorId && ctx.profile?.preferredInstructorIds.includes(t.instructorId)) { relevance += 1; signals.push("prefers this instructor"); }
    if ((ctx.profile?.attended28d ?? 0) > 0) { relevance += 1; signals.push("attended in the last 28 days"); }
  }
  return { eligible: reasons.length === 0, channel, reasons: [...new Set(reasons)], relevance, signals };
}

export interface SpotFit {
  score: number;
  /** Whether this member is a likely taker at all. Members who do not qualify are never invited. */
  qualifies: boolean;
  signals: string[];
}

/**
 * How likely a member is to take THIS freed spot, from what they have actually done. Deliberately stricter than the
 * quiet-class ranking, where living near the studio is enough: a freed spot is one seat and a short window, so a
 * member qualifies only when their own history says they would come:
 *  - they usually attend at this hour AND on this weekday (it is their slot); or
 *  - their favorite instructor is teaching it, even at another time or another studio; or
 *  - they usually attend at this hour and this is their usual studio;
 * and they have attended within the last 28 days (someone who has drifted away is a win-back, not a spot-filler).
 * Score (for ranking only): usual hour 4, usual weekday 2, favorite instructor 4, usual studio 2, recent attendance 1.
 */
export function freedSpotFit(ctx: MemberContext, t: { startsAt: Date; locationId: string; instructorId: string | null }, tz: string): SpotFit {
  const p = ctx.profile;
  if (!p || p.attended28d <= 0) return { score: 0, qualifies: false, signals: [] };
  const local = localParts(t.startsAt, tz);
  const hour = p.preferredHours.includes(local.hour);
  const weekday = p.preferredWeekdays.includes(local.weekday);
  const instructor = Boolean(t.instructorId && p.preferredInstructorIds.includes(t.instructorId));
  const studio = (ctx.preferredLocationId ?? p.preferredLocationId) === t.locationId;
  const signals: string[] = [];
  if (hour && weekday) signals.push("usually attends this day and hour");
  else if (hour) signals.push("usually attends at this hour");
  else if (weekday) signals.push("usually attends on this weekday");
  if (instructor) signals.push("favorite instructor is teaching");
  if (studio) signals.push("usual studio");
  signals.push("attended in the last 28 days");
  const score = (hour ? 4 : 0) + (weekday ? 2 : 0) + (instructor ? 4 : 0) + (studio ? 2 : 0) + 1;
  return { score, qualifies: (hour && weekday) || instructor || (hour && studio), signals };
}

/** Deterministic 0-99 bucket for holdout assignment: reproducible and auditable. */
export function holdoutBucket(campaignId: string, memberId: string): number {
  let h = 2166136261;
  for (const ch of `${campaignId}:${memberId}`) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % 100;
}

export const isHoldout = (campaignId: string, memberId: string, holdoutPct: number) => holdoutBucket(campaignId, memberId) < holdoutPct;

// ---------------------------------------------------------------------------
// Quiet-class rules
// ---------------------------------------------------------------------------

export interface QuietClassFacts {
  status: string;
  hoursUntilStart: number;
  bookable: number;
  confirmed: number;
}

export type ClassStopReason = "class_canceled" | "too_close_to_start" | "class_started" | "target_reached" | "not_enough_open_spots" | "class_full";

/**
 * Whether a promotion for this class may still be sent. Rechecked immediately before
 * every dispatch: capacity changes between evaluation and send.
 */
export function classStopReason(
  f: QuietClassFacts, cfg: { targetOccupancy: number; minNoticeHours: number; minOpenSpots: number },
): ClassStopReason | null {
  if (f.status === "canceled") return "class_canceled";
  if (f.status !== "scheduled" || f.hoursUntilStart <= 0) return "class_started";
  if (f.hoursUntilStart < cfg.minNoticeHours) return "too_close_to_start";
  const remaining = f.bookable - f.confirmed;
  if (remaining <= 0) return "class_full";
  if (f.bookable > 0 && f.confirmed / f.bookable >= cfg.targetOccupancy) return "target_reached";
  if (remaining < cfg.minOpenSpots) return "not_enough_open_spots";
  return null;
}

export const isQuiet = (confirmed: number, bookable: number, threshold: number) => bookable > 0 && confirmed / bookable < threshold;

/** Invitations needed to reach the occupancy target, over-inviting for expected response rate. */
export function invitationBudget(
  f: { bookable: number; confirmed: number }, cfg: { targetOccupancy: number; maxRecipientsPerClass: number }, inviteMultiplier = 4,
): number {
  const needed = Math.max(0, Math.ceil(cfg.targetOccupancy * f.bookable) - f.confirmed);
  return Math.min(cfg.maxRecipientsPerClass, needed * inviteMultiplier);
}
