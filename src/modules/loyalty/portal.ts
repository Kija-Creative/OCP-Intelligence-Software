/**
 * Member portal logic: everything the mobile member app and the public enrollment page need,
 * kept framework-free (takes a Queryable / Database) so it is unit and integration testable.
 *
 * Data access rules
 *  - Anything a member may see runs through a member-actor transaction (role `authenticated`,
 *    RLS enforced): a member can only ever read their own ledger, rewards, reservations and
 *    preferences. The functions taking a `tx` expect to be called inside `withActor(db, member, ...)`.
 *  - A few facts members cannot read through RLS (derived attendance profile, class headcount,
 *    organization lookups for the public enrollment page, consent audit trail) use narrow
 *    SYSTEM queries that ALWAYS filter by organization_id and by the single member concerned and
 *    return only the fields needed (never another member's identity).
 */
import { z } from "zod";
import type { Database, Queryable } from "@/lib/database/types";
import { SYSTEM, withActor, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import {
  DEFAULT_BRANDING, DEFAULT_MESSAGING_CONFIG, mergeConfig, type MessagingConfig, type OrgBranding,
} from "@/config/defaults";
import { isAllowedBookingUrl } from "@/lib/security/urls";
import { rateLimit } from "@/lib/security/rate-limit";
import { safeEqual, sha256 } from "@/lib/security/crypto";
import { addDays, addMinutes, localParts } from "@/lib/time";
import { optInMember, unsubscribeMember } from "@/modules/notifications/consent";
import { evaluateSendPolicy } from "@/modules/notifications/policy";
import { appendFooter } from "@/modules/notifications/templates";
import { getProviders, type MessageProvider } from "@/modules/notifications/providers";
import { LoyaltyError, REDEEM_TOKEN_TTL_SECONDS, createRedemptionToken, enrollMember } from "./service";
import { cycleState, milestoneThreshold, nextMilestone, normalizeRedemptionCode, type MilestoneRule } from "./rules";

// ===========================================================================
// Small pure helpers
// ===========================================================================

/** "Complimentary grip socks" -> "complimentary grip socks"; acronyms ("VIP pass") are left alone. */
export function lowerFirst(s: string): string {
  return s.length > 1 && s[0] === s[0].toUpperCase() && s[1] === s[1].toLowerCase() ? s[0].toLowerCase() + s.slice(1) : s;
}

export const stampsAwayCopy = (away: number, rewardName: string) =>
  `${away} more stamp${away === 1 ? "" : "s"} to ${lowerFirst(rewardName)}`;

/** "K7M2XQ9P" -> "K7M2-XQ9P": easier to read aloud and type at the desk. */
export function formatRedemptionCode(code: string): string {
  const c = normalizeRedemptionCode(code);
  return c.match(/.{1,4}/g)?.join("-") ?? c;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [user, domain] = email.split("@");
  if (!user || !domain) return null;
  return `${user[0]}${"•".repeat(Math.min(5, Math.max(2, user.length - 1)))}@${domain}`;
}

export function maskPhone(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}

/** Only https URLs may be rendered as external links (terms, support pages). */
export function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Last four digits of a phone number, or null when fewer than four digits are on file. */
export function phoneLast4(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : null;
}

// ===========================================================================
// Booking links: verified URLs only, never invented
// ===========================================================================

export interface VerifiedLink {
  url: string;
  source: "class" | "studio" | "organization";
}

/**
 * The first candidate URL that is https and on the organization's verified host allow-list.
 * Order: the class's own booking URL, then the studio schedule page, then the organization schedule
 * page. Returns null when nothing verified exists: callers must then show NO link ("Book in the
 * studio app"), never a constructed deep link.
 */
export function verifiedBookingLink(i: {
  classBookingUrl?: string | null;
  locationScheduleUrl?: string | null;
  brandingScheduleUrl?: string | null;
  allowedHosts: string[];
}): VerifiedLink | null {
  const candidates: [string | null | undefined, VerifiedLink["source"]][] = [
    [i.classBookingUrl, "class"], [i.locationScheduleUrl, "studio"], [i.brandingScheduleUrl, "organization"],
  ];
  for (const [url, source] of candidates) if (url && isAllowedBookingUrl(url, i.allowedHosts)) return { url, source };
  return null;
}

// ===========================================================================
// Stamp card view model (pure)
// ===========================================================================

export interface CardRule { id: string; name: string; rewardType: string; milestoneStamps: number; repeatEachCycle: boolean }
export interface CardIssued { ruleId: string; cycleNumber: number; status: "available" | "redeemed" | "expired" | "voided" }

/**
 * earned          a stamp on this card                       (filled circle + check)
 * reward_ready    a reward milestone you have unlocked       (filled hexagon + gift, pulsing)
 * reward_used     a milestone whose reward was redeemed      (muted hexagon)
 * reward_closed   a milestone whose reward expired/withdrawn (muted hexagon + cross)
 * milestone_ahead a reward milestone still to come           (dashed rounded square + gift outline)
 * ahead           a plain stamp still to earn                (dashed circle + number)
 */
export type StampSlotState = "earned" | "reward_ready" | "reward_used" | "reward_closed" | "milestone_ahead" | "ahead";
export type MilestoneState = "ready" | "used" | "closed" | "ahead" | "pending";

export interface StampSlot {
  position: number;
  state: StampSlotState;
  /** Plain-language description (used as accessible text and in the legend). */
  label: string;
  rewardType: string | null;
}

export interface MilestoneView {
  ruleId: string;
  position: number;
  name: string;
  rewardType: string;
  state: MilestoneState;
  stampsAway: number;
  text: string;
}

export interface StampCardView {
  cycleLength: number;
  currentCycle: number;
  currentCycleStamps: number;
  completedCycles: number;
  lifetimeStamps: number;
  /** True right after a card filled up and a fresh one started. */
  justCompleted: boolean;
  slots: StampSlot[];
  milestones: MilestoneView[];
  next: { name: string; rewardType: string; stampsAway: number; fraction: number; text: string } | null;
}

const SLOT_PRIORITY: MilestoneState[] = ["ready", "used", "closed", "pending"];

export function buildStampCard(i: { cycleLength: number; lifetimeStamps: number; rules: CardRule[]; issued: CardIssued[] }): StampCardView {
  const len = i.cycleLength;
  const st = cycleState(i.lifetimeStamps, len);
  // A rule that does not repeat only exists on the first card; a milestone beyond the card length is unreachable.
  const applicable = i.rules.filter((r) => r.milestoneStamps >= 1 && r.milestoneStamps <= len && (r.repeatEachCycle || st.currentCycle === 1));

  const milestones: MilestoneView[] = applicable
    .map((r): MilestoneView => {
      const reached = st.currentCycleStamps >= r.milestoneStamps;
      const issued = i.issued.find((x) => x.ruleId === r.id && x.cycleNumber === st.currentCycle);
      const away = Math.max(0, r.milestoneStamps - st.currentCycleStamps);
      if (!reached) {
        return { ruleId: r.id, position: r.milestoneStamps, name: r.name, rewardType: r.rewardType, state: "ahead", stampsAway: away, text: `${away} more stamp${away === 1 ? "" : "s"} to go` };
      }
      if (issued?.status === "available") return { ruleId: r.id, position: r.milestoneStamps, name: r.name, rewardType: r.rewardType, state: "ready", stampsAway: 0, text: "Ready: show it at the desk" };
      if (issued?.status === "redeemed") return { ruleId: r.id, position: r.milestoneStamps, name: r.name, rewardType: r.rewardType, state: "used", stampsAway: 0, text: "Used" };
      if (issued) return { ruleId: r.id, position: r.milestoneStamps, name: r.name, rewardType: r.rewardType, state: "closed", stampsAway: 0, text: "Expired or withdrawn" };
      return { ruleId: r.id, position: r.milestoneStamps, name: r.name, rewardType: r.rewardType, state: "pending", stampsAway: 0, text: "Reached: the studio will confirm this reward" };
    })
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name));

  const slots: StampSlot[] = [];
  for (let p = 1; p <= len; p++) {
    const here = milestones.filter((m) => m.position === p);
    const names = here.map((m) => m.name).join(" and ");
    const prefix = `Stamp ${p} of ${len}`;
    if (here.length === 0) {
      slots.push(p <= st.currentCycleStamps
        ? { position: p, state: "earned", label: `${prefix}: earned`, rewardType: null }
        : { position: p, state: "ahead", label: `${prefix}: still to earn`, rewardType: null });
      continue;
    }
    if (here[0].state === "ahead") {
      slots.push({ position: p, state: "milestone_ahead", label: `${prefix}: reward ahead (${names}), ${here[0].stampsAway} more stamp${here[0].stampsAway === 1 ? "" : "s"} to go`, rewardType: here[0].rewardType });
      continue;
    }
    const top = SLOT_PRIORITY.find((s) => here.some((m) => m.state === s)) ?? "pending";
    const rep = here.find((m) => m.state === top) ?? here[0];
    if (top === "ready") slots.push({ position: p, state: "reward_ready", label: `${prefix}: reward ready (${names})`, rewardType: rep.rewardType });
    else if (top === "used") slots.push({ position: p, state: "reward_used", label: `${prefix}: reward used (${names})`, rewardType: rep.rewardType });
    else if (top === "closed") slots.push({ position: p, state: "reward_closed", label: `${prefix}: reward expired or withdrawn (${names})`, rewardType: rep.rewardType });
    else slots.push({ position: p, state: "earned", label: `${prefix}: earned`, rewardType: null });
  }

  // Progress between the previous reward threshold and the next one.
  const ms: MilestoneRule[] = i.rules.map((r) => ({ id: r.id, milestoneStamps: r.milestoneStamps, repeatEachCycle: r.repeatEachCycle }));
  const nm = nextMilestone(i.lifetimeStamps, len, ms);
  let next: StampCardView["next"] = null;
  if (nm) {
    const rule = i.rules.find((r) => r.id === nm.ruleId)!;
    let from = 0;
    for (const r of ms) {
      if (r.milestoneStamps > len) continue;
      for (const c of [st.currentCycle - 1, st.currentCycle]) {
        if (c < 1 || (!r.repeatEachCycle && c > 1)) continue;
        const t = milestoneThreshold(r, c, len);
        if (t <= i.lifetimeStamps && t > from) from = t;
      }
    }
    const span = nm.threshold - from;
    const fraction = span > 0 ? Math.min(1, Math.max(0, (i.lifetimeStamps - from) / span)) : 0;
    next = { name: rule.name, rewardType: rule.rewardType, stampsAway: nm.stampsAway, fraction, text: stampsAwayCopy(nm.stampsAway, rule.name) };
  }

  return {
    cycleLength: len, currentCycle: st.currentCycle, currentCycleStamps: st.currentCycleStamps,
    completedCycles: st.completedCycles, lifetimeStamps: i.lifetimeStamps,
    justCompleted: st.currentCycleStamps === 0 && st.completedCycles > 0,
    slots, milestones, next,
  };
}

// ===========================================================================
// Rewards
// ===========================================================================

export type RewardStatus = "available" | "redeemed" | "expired" | "voided";

export interface RewardItem {
  id: string;
  ruleId: string;
  name: string;
  description: string | null;
  rewardType: string;
  terms: string | null;
  status: RewardStatus;
  redemptionCode: string;
  redemptionCodeDisplay: string;
  issuedAt: Date;
  expiresAt: Date | null;
  redeemedAt: Date | null;
  redeemedAtStudio: string | null;
  cycleNumber: number;
  requiresStaffFulfillment: boolean;
  /** Studio names where the reward can be redeemed; null = every studio. */
  studios: string[] | null;
}

export interface RewardsView {
  available: RewardItem[];
  redeemed: RewardItem[];
  /** Expired and withdrawn (stamps reversed) rewards. */
  expired: RewardItem[];
  all: RewardItem[];
}

interface RewardRow {
  id: string; status: RewardStatus; issued_at: Date; expires_at: Date | null; redemption_code: string; cycle_number: number;
  reward_rule_id: string; name: string; description: string | null; reward_type: string; terms: string | null;
  requires_staff_fulfillment: boolean; applicable_location_ids: string[] | null; redeemed_at: Date | null; redeemed_studio: string | null;
}

async function studioNames(tx: Queryable): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ id: string; name: string }>("select id, name from locations order by name");
  return new Map(rows.map((r) => [r.id, r.name] as const));
}

const REWARD_SELECT = `
  select ir.id, ir.status, ir.issued_at, ir.expires_at, ir.redemption_code, ir.cycle_number, ir.reward_rule_id,
         rr.name, rr.description, rr.reward_type, rr.terms, rr.requires_staff_fulfillment, rr.applicable_location_ids,
         rd.redeemed_at, rl.name as redeemed_studio
    from issued_rewards ir
    join reward_rules rr on rr.id = ir.reward_rule_id
    left join reward_redemptions rd on rd.issued_reward_id = ir.id
    left join locations rl on rl.id = rd.location_id`;

function toRewardItem(r: RewardRow, studios: Map<string, string>, now: Date): RewardItem {
  // The expiry job may not have run yet: an elapsed expiry date is treated as expired.
  const status: RewardStatus = r.status === "available" && r.expires_at && r.expires_at <= now ? "expired" : r.status;
  return {
    id: r.id, ruleId: r.reward_rule_id, name: r.name, description: r.description, rewardType: r.reward_type, terms: r.terms,
    status, redemptionCode: r.redemption_code, redemptionCodeDisplay: formatRedemptionCode(r.redemption_code),
    issuedAt: r.issued_at, expiresAt: r.expires_at, redeemedAt: r.redeemed_at, redeemedAtStudio: r.redeemed_studio,
    cycleNumber: r.cycle_number, requiresStaffFulfillment: r.requires_staff_fulfillment,
    studios: r.applicable_location_ids ? r.applicable_location_ids.map((id) => studios.get(id)).filter((n): n is string => Boolean(n)) : null,
  };
}

/** The member's rewards (RLS limits issued_rewards to the acting member's own rows). */
export async function listRewards(tx: Queryable, memberId: string, now: Date): Promise<RewardsView> {
  const { rows } = await tx.query<RewardRow>(`${REWARD_SELECT} where ir.member_id = $1 order by ir.issued_at desc, ir.id`, [memberId]);
  const studios = await studioNames(tx);
  const all = rows.map((r) => toRewardItem(r, studios, now));
  const far = Number.MAX_SAFE_INTEGER;
  return {
    all,
    available: all.filter((r) => r.status === "available").sort((a, b) => (a.expiresAt?.getTime() ?? far) - (b.expiresAt?.getTime() ?? far)),
    redeemed: all.filter((r) => r.status === "redeemed").sort((a, b) => (b.redeemedAt?.getTime() ?? 0) - (a.redeemedAt?.getTime() ?? 0)),
    expired: all.filter((r) => r.status === "expired" || r.status === "voided").sort((a, b) => (b.expiresAt?.getTime() ?? 0) - (a.expiresAt?.getTime() ?? 0)),
  };
}

export interface RedeemPass {
  reward: RewardItem;
  /** Signed, expiring token encoded in the QR code. */
  token: string;
  tokenExpiresAt: Date;
  ttlSeconds: number;
}

/**
 * The reward screen shown to staff. Only the member's OWN, still-available, unexpired reward qualifies
 * (the query runs under the member's RLS, and the member id is also matched explicitly).
 */
export async function getRedeemPass(tx: Queryable, input: { memberId: string; organizationId: string; issuedRewardId: string; now: Date }): Promise<RedeemPass | null> {
  const { rows } = await tx.query<RewardRow>(
    `${REWARD_SELECT} where ir.id = $1 and ir.member_id = $2 and ir.organization_id = $3 and ir.status = 'available'
        and (ir.expires_at is null or ir.expires_at > $4)`,
    [input.issuedRewardId, input.memberId, input.organizationId, input.now.toISOString()]);
  if (!rows[0]) return null;
  const studios = await studioNames(tx);
  const reward = toRewardItem(rows[0], studios, input.now);
  return {
    reward,
    token: createRedemptionToken(reward.id, input.organizationId, input.now),
    tokenExpiresAt: new Date(input.now.getTime() + REDEEM_TOKEN_TTL_SECONDS * 1000),
    ttlSeconds: REDEEM_TOKEN_TTL_SECONDS,
  };
}

// ===========================================================================
// Messaging basics (allowed link hosts, support contact)
// ===========================================================================

export async function loadMessagingBasics(q: Queryable, organizationId: string): Promise<MessagingConfig> {
  const { rows } = await q.query<{ messaging_config: unknown }>(
    "select messaging_config from organization_settings where organization_id = $1", [organizationId]);
  return mergeConfig(DEFAULT_MESSAGING_CONFIG, rows[0]?.messaging_config);
}

// ===========================================================================
// Home
// ===========================================================================

export interface PromotionView {
  id: string;
  name: string;
  multiplier: number;
  startsAt: Date;
  endsAt: Date;
  terms: string;
  /** "enrolled": the member holds at least one booking under it. "eligible": open to every member. */
  status: "enrolled" | "eligible";
  enrolledClasses: number;
  upcomingEnrolledClasses: number;
  howItApplies: string;
  scope: string[];
  perMemberCap: number | null;
}

export interface PortalHome {
  member: { id: string; organizationId: string; firstName: string; preferredStudioId: string | null; preferredStudioName: string | null };
  enrolled: boolean;
  account: { id: string; code: string; status: "active" | "suspended" | "closed"; enrolledAt: Date; programName: string; programTerms: string | null } | null;
  card: StampCardView | null;
  /** Eligible attendance = 'earn' ledger entries that have not been reversed. */
  eligibleAttendance: number;
  rewards: RewardsView;
  promotions: PromotionView[];
}

interface PromotionRow {
  id: string; name: string; multiplier: number; starts_at: Date; ends_at: Date; terms: string; min_action: string;
  max_bonus_stamps_per_member: number | null; member_eligibility: Record<string, unknown>; class_selector: Record<string, unknown>;
  enrolled_count: number; upcoming_enrolled: number;
}

async function loadPromotions(tx: Queryable, input: { memberId: string; organizationId: string; now: Date; studios: Map<string, string> }): Promise<PromotionView[]> {
  const { rows } = await tx.query<PromotionRow>(
    `select p.id, p.name, p.multiplier, p.starts_at, p.ends_at, p.terms, p.min_action, p.max_bonus_stamps_per_member,
            p.member_eligibility, p.class_selector,
            (select count(*)::int from promotion_enrollments pe where pe.promotion_id = p.id and pe.member_id = $1) as enrolled_count,
            (select count(*)::int from promotion_enrollments pe join classes c on c.id = pe.class_id
              where pe.promotion_id = p.id and pe.member_id = $1 and c.status = 'scheduled' and c.starts_at > $3) as upcoming_enrolled
       from promotions p
      where p.organization_id = $2 and p.status = 'active' and p.starts_at <= $3 and p.ends_at > $3
      order by p.ends_at, p.name`,
    [input.memberId, input.organizationId, input.now.toISOString()]);

  // "Eligible" is only claimed for promotions open to every member: member_eligibility rules are not
  // evaluated here, so a restricted promotion is listed only once the member actually holds a booking under it.
  const visible = rows.filter((r) => r.enrolled_count > 0 || Object.keys(r.member_eligibility ?? {}).length === 0);
  const typeIds = [...new Set(visible.flatMap((r) => (Array.isArray(r.class_selector?.class_type_ids) ? (r.class_selector.class_type_ids as string[]) : [])))];
  const typeNames = new Map<string, string>();
  if (typeIds.length) {
    const t = await tx.query<{ id: string; name: string }>("select id, name from class_types where id = any($1::uuid[])", [typeIds]);
    for (const x of t.rows) typeNames.set(x.id, x.name);
  }
  return visible.map((r): PromotionView => {
    const scope: string[] = [];
    const sel = r.class_selector ?? {};
    if (Array.isArray(sel.location_ids)) scope.push(`Studios: ${(sel.location_ids as string[]).map((id) => input.studios.get(id)).filter(Boolean).join(", ") || "selected studios"}`);
    if (Array.isArray(sel.class_type_ids)) scope.push(`Classes: ${(sel.class_type_ids as string[]).map((id) => typeNames.get(id)).filter(Boolean).join(", ") || "selected class types"}`);
    if (Array.isArray(sel.class_ids)) scope.push("Selected classes only");
    return {
      id: r.id, name: r.name, multiplier: r.multiplier, startsAt: r.starts_at, endsAt: r.ends_at, terms: r.terms,
      status: r.enrolled_count > 0 ? "enrolled" : "eligible",
      enrolledClasses: r.enrolled_count, upcomingEnrolledClasses: r.upcoming_enrolled,
      howItApplies: r.min_action === "any_booking"
        ? "Applies to any qualifying booking in the promotion window, including classes you had already booked."
        : "Applies to qualifying classes you book after the promotion starts. Bonus stamps are added after you attend.",
      scope, perMemberCap: r.max_bonus_stamps_per_member,
    };
  });
}

/** Everything the home screen needs. Call inside a member-actor transaction. Null when the member is not visible. */
export async function getPortalHome(tx: Queryable, memberId: string, now: Date): Promise<PortalHome | null> {
  const m = await tx.query<{ id: string; organization_id: string; first_name: string; preferred_location_id: string | null; studio: string | null }>(
    `select m.id, m.organization_id, m.first_name, m.preferred_location_id, l.name as studio
       from members m left join locations l on l.id = m.preferred_location_id where m.id = $1`, [memberId]);
  const member = m.rows[0];
  if (!member) return null;

  const acc = await tx.query<{
    id: string; account_code: string; status: "active" | "suspended" | "closed"; enrolled_at: Date; lifetime_stamps: number;
    program_id: string; program_name: string; cycle_length: number; terms: string | null;
  }>(
    `select a.id, a.account_code, a.status, a.enrolled_at, a.lifetime_stamps, a.program_id, p.name as program_name, p.cycle_length, p.terms
       from loyalty_accounts a join loyalty_programs p on p.id = a.program_id
      where a.member_id = $1 and a.status <> 'closed' and p.status = 'active'`, [memberId]);
  const a = acc.rows[0];
  const rewards = await listRewards(tx, memberId, now);
  const studios = await studioNames(tx);
  const promotions = await loadPromotions(tx, { memberId, organizationId: member.organization_id, now, studios });

  const base = { id: member.id, organizationId: member.organization_id, firstName: member.first_name, preferredStudioId: member.preferred_location_id, preferredStudioName: member.studio };
  if (!a) return { member: base, enrolled: false, account: null, card: null, eligibleAttendance: 0, rewards, promotions };

  const rules = await tx.query<{ id: string; name: string; reward_type: string; milestone_stamps: number; repeat_each_cycle: boolean }>(
    "select id, name, reward_type, milestone_stamps, repeat_each_cycle from reward_rules where program_id = $1 and is_active order by milestone_stamps, name", [a.program_id]);
  const card = buildStampCard({
    cycleLength: a.cycle_length, lifetimeStamps: a.lifetime_stamps,
    rules: rules.rows.map((r) => ({ id: r.id, name: r.name, rewardType: r.reward_type, milestoneStamps: r.milestone_stamps, repeatEachCycle: r.repeat_each_cycle })),
    issued: rewards.all.map((r) => ({ ruleId: r.ruleId, cycleNumber: r.cycleNumber, status: r.status })),
  });
  const att = await tx.query<{ n: number }>(
    `select count(*)::int as n from loyalty_ledger l
      where l.member_id = $1 and l.entry_type = 'earn' and not exists (select 1 from loyalty_ledger r where r.reverses_entry_id = l.id)`, [memberId]);
  return {
    member: base, enrolled: true,
    account: { id: a.id, code: a.account_code, status: a.status, enrolledAt: a.enrolled_at, programName: a.program_name, programTerms: a.terms },
    card, eligibleAttendance: att.rows[0]?.n ?? 0, rewards, promotions,
  };
}

// ===========================================================================
// Recommended classes
// ===========================================================================

export interface RecommendedClass {
  classId: string;
  className: string;
  instructorName: string | null;
  studioId: string;
  studioName: string;
  startsAt: Date;
  spotsLeft: number;
  /** Why it was suggested (explainable, derived from the member's own history/choices). */
  reasons: string[];
  /** Verified booking link, or null (then show "Book in the studio app"). */
  link: VerifiedLink | null;
}

/** Classes are suggested when they start within this many days. */
export const RECOMMEND_WINDOW_DAYS = 7;

export interface RecommendationResult {
  classes: RecommendedClass[];
  basis: { studioId: string | null; studioName: string | null; hours: number[]; kind: "studio_and_hours" | "studio_only" | "no_preferences" };
}

/** True when a class starts in (or within an hour of) one of the member's usual attendance hours (check-in is a few minutes before the start). */
export function matchesPreferredHour(startsAt: Date, tz: string, hours: number[]): boolean {
  if (hours.length === 0) return false;
  const a = localParts(startsAt, tz).hour;
  const b = localParts(addMinutes(startsAt, -15), tz).hour;
  return hours.includes(a) || hours.includes(b);
}

interface CandidateRow {
  id: string; starts_at: Date; bookable_capacity: number; booking_url: string | null; location_id: string; location_name: string; schedule_url: string | null;
  class_name: string | null; instructor_name: string | null; already_booked: boolean;
}

export async function recommendedClasses(db: Database, input: {
  organizationId: string; memberId: string; now: Date; tz: string;
  brandingScheduleUrl: string | null; allowedHosts: string[]; days?: number; limit?: number;
}): Promise<RecommendationResult> {
  const org = input.organizationId;
  const days = input.days ?? RECOMMEND_WINDOW_DAYS;
  const limit = input.limit ?? 6;

  // SYSTEM, one member, one org: the derived attendance profile is not readable by members.
  const prof = await db.query<{ chosen: string | null; derived: string | null; hours: number[] | null; weekdays: number[] | null }>(
    `select m.preferred_location_id as chosen, p.preferred_location_id as derived, p.preferred_hours as hours, p.preferred_weekdays as weekdays
       from members m
       left join lateral (select * from member_attendance_profiles pp where pp.organization_id = m.organization_id and pp.member_id = m.id order by pp.as_of desc limit 1) p on true
      where m.id = $2 and m.organization_id = $1`, [org, input.memberId]);
  const p = prof.rows[0];
  const studioId = p?.chosen ?? p?.derived ?? null;
  const hours = p?.hours ?? [];
  const weekdays = p?.weekdays ?? [];
  if (!studioId && hours.length === 0) return { classes: [], basis: { studioId: null, studioName: null, hours: [], kind: "no_preferences" } };

  const actor: Actor = { kind: "member", memberId: input.memberId };
  const { rows, studioName } = await withActor(db, actor, async (tx) => {
    const r = await tx.query<CandidateRow>(
      `select c.id, c.starts_at, c.bookable_capacity, c.booking_url, c.location_id, l.name as location_name, l.schedule_url,
              ct.name as class_name, i.name as instructor_name,
              exists (select 1 from reservations r where r.class_id = c.id and r.member_id = $2 and r.status in ('confirmed', 'waitlisted')) as already_booked
         from classes c join locations l on l.id = c.location_id and l.is_active
         left join class_types ct on ct.id = c.class_type_id left join instructors i on i.id = c.instructor_id
        where c.organization_id = $1 and c.status = 'scheduled' and c.starts_at > $3 and c.starts_at <= $4
          and ($5::uuid is null or c.location_id = $5::uuid)
        order by c.starts_at limit 300`,
      [org, input.memberId, input.now.toISOString(), addDays(input.now, days).toISOString(), studioId]);
    const n = studioId ? await tx.query<{ name: string }>("select name from locations where id = $1", [studioId]) : { rows: [] as { name: string }[] };
    return { rows: r.rows, studioName: n.rows[0]?.name ?? null };
  });
  const open = rows.filter((r) => !r.already_booked);
  if (open.length === 0) return { classes: [], basis: { studioId, studioName, hours, kind: hours.length ? "studio_and_hours" : "studio_only" } };

  // Headcount is the one cross-member fact needed (spots left): a count per class, no identities.
  const counts = await db.query<{ class_id: string; n: number }>(
    `select class_id, count(*)::int as n from reservations
      where organization_id = $1 and class_id = any($2::uuid[]) and status = 'confirmed' group by class_id`,
    [org, open.map((r) => r.id)]);
  const confirmed = new Map(counts.rows.map((r) => [r.class_id, r.n] as const));

  const scored = open
    .map((r) => {
      const left = r.bookable_capacity - (confirmed.get(r.id) ?? 0);
      const hourMatch = matchesPreferredHour(r.starts_at, input.tz, hours);
      const dayMatch = weekdays.includes(localParts(r.starts_at, input.tz).weekday);
      const reasons: string[] = [];
      if (studioId) reasons.push("Your preferred studio");
      if (hourMatch) reasons.push("Around the time you usually come");
      if (dayMatch) reasons.push("A day you usually come");
      return { r, left, hourMatch, score: (hourMatch ? 2 : 0) + (dayMatch ? 1 : 0), reasons };
    })
    // at least one spot, and (when we know their usual hours) near those hours
    .filter((s) => s.left >= 1 && (hours.length === 0 || s.hourMatch))
    .sort((a, b) => b.score - a.score || a.r.starts_at.getTime() - b.r.starts_at.getTime())
    .slice(0, limit);

  const classes = scored.map((s): RecommendedClass => ({
    classId: s.r.id, className: s.r.class_name ?? "Class", instructorName: s.r.instructor_name, studioId: s.r.location_id,
    studioName: s.r.location_name, startsAt: s.r.starts_at, spotsLeft: s.left, reasons: s.reasons,
    link: verifiedBookingLink({ classBookingUrl: s.r.booking_url, locationScheduleUrl: s.r.schedule_url, brandingScheduleUrl: input.brandingScheduleUrl, allowedHosts: input.allowedHosts }),
  }));
  return { classes, basis: { studioId, studioName, hours, kind: hours.length ? "studio_and_hours" : "studio_only" } };
}

// ===========================================================================
// History (paginated timeline)
// ===========================================================================

export interface HistoryEntry {
  kind: "stamp" | "bonus" | "adjustment" | "reversal" | "credit" | "redemption";
  id: string;
  at: Date;
  title: string;
  studio: string | null;
  /** Signed stamp change; null for redemptions. */
  stamps: number | null;
  /** Bonus reason (system-generated), never staff free text. */
  note: string | null;
}

export interface HistoryPage { entries: HistoryEntry[]; total: number; page: number; pageSize: number; pageCount: number }

export function parsePage(raw: string | string[] | undefined): number {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n >= 1 && n <= 10_000 ? n : 1;
}

export async function history(tx: Queryable, memberId: string, opts: { page?: number; pageSize?: number } = {}): Promise<HistoryPage> {
  const pageSize = Math.min(50, Math.max(1, opts.pageSize ?? 15));
  const tot = await tx.query<{ n: number }>(
    `select ((select count(*) from loyalty_ledger where member_id = $1) + (select count(*) from reward_redemptions where member_id = $1))::int as n`, [memberId]);
  const total = tot.rows[0]?.n ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, opts.page ?? 1), pageCount);

  const { rows } = await tx.query<{
    kind: "stamp" | "redemption"; id: string; at: Date; entry_type: string | null; stamps: number | null; reason: string | null;
    class_name: string | null; studio: string | null; promotion_name: string | null; reward_name: string | null;
  }>(
    `select * from (
       select 'stamp'::text as kind, l.id, coalesce(c.starts_at, l.created_at) as at, l.entry_type, l.stamps, l.reason,
              ct.name as class_name, loc.name as studio, p.name as promotion_name, null::text as reward_name
         from loyalty_ledger l
         left join classes c on c.id = l.class_id
         left join class_types ct on ct.id = c.class_type_id
         left join locations loc on loc.id = c.location_id
         left join promotions p on p.id = l.promotion_id
        where l.member_id = $1
       union all
       select 'redemption'::text, rd.id, rd.redeemed_at, null::text, null::int, null::text,
              null::text, loc.name, null::text, rr.name
         from reward_redemptions rd
         join reward_rules rr on rr.id = rd.reward_rule_id
         left join locations loc on loc.id = rd.location_id
        where rd.member_id = $1
     ) t order by at desc, id limit $2 offset $3`,
    [memberId, pageSize, (page - 1) * pageSize]);

  const entries = rows.map((r): HistoryEntry => {
    if (r.kind === "redemption") return { kind: "redemption", id: r.id, at: r.at, title: `Reward used: ${r.reward_name ?? "reward"}`, studio: r.studio, stamps: null, note: null };
    const cls = r.class_name ?? "Class";
    switch (r.entry_type) {
      case "bonus":
        return { kind: "bonus", id: r.id, at: r.at, title: cls, studio: r.studio, stamps: r.stamps, note: r.promotion_name ? `Bonus: ${r.promotion_name}` : `Bonus stamps${r.reason ? ` (${r.reason})` : ""}` };
      case "historical_credit":
        return { kind: "credit", id: r.id, at: r.at, title: "Earlier classes credited", studio: null, stamps: r.stamps, note: null };
      // Adjustment / reversal reasons are typed by staff and can hold internal notes: never shown to members.
      case "adjustment":
        return { kind: "adjustment", id: r.id, at: r.at, title: "Studio adjustment", studio: null, stamps: r.stamps, note: null };
      case "reversal":
        return { kind: "reversal", id: r.id, at: r.at, title: "Stamp corrected by the studio", studio: null, stamps: r.stamps, note: null };
      default:
        return { kind: "stamp", id: r.id, at: r.at, title: cls, studio: r.studio, stamps: r.stamps, note: null };
    }
  });
  return { entries, total, page, pageSize, pageCount };
}

// ===========================================================================
// Preferences and consent
// ===========================================================================

/** Bumped whenever the consent wording below changes: recorded with every opt-in/opt-out. */
export const CONSENT_TEXT_VERSION = "portal-v1";

export function consentCopy(businessName: string) {
  return {
    email: {
      heading: "Offers and news by email",
      wording: `Yes, email me offers, bonus-stamp promotions and studio news from ${businessName} at the email address on file. You can change this at any time here or with the unsubscribe link in any email.`,
    },
    sms: {
      heading: "Offers and class openings by text",
      wording: `Yes, text me offers and class openings from ${businessName} at the phone number on file. Message frequency varies. Message and data rates may apply. Reply STOP to opt out. Consent is not a condition of any purchase.`,
    },
    transactional: "Secure sign-in links, reward confirmations and account notices are always on. They are service messages, not marketing, and cannot be turned off here.",
  };
}

export type ConsentStatus = "opted_in" | "opted_out" | "unknown";
export interface ConsentView { status: ConsentStatus; source: string | null; textVersion: string | null; updatedAt: Date | null; hasAddress: boolean; maskedAddress: string | null }

export interface PreferencesView {
  email: ConsentView;
  sms: ConsentView;
  preferredStudioId: string | null;
  studios: { id: string; name: string }[];
}

export async function getPreferences(tx: Queryable, memberId: string): Promise<PreferencesView | null> {
  const m = await tx.query<{ email: string | null; phone: string | null; preferred_location_id: string | null }>(
    "select email, phone, preferred_location_id from members where id = $1", [memberId]);
  const member = m.rows[0];
  if (!member) return null;
  const prefs = await tx.query<{ channel: "email" | "sms"; status: ConsentStatus; source: string | null; consent_text_version: string | null; updated_at: Date }>(
    "select channel, status, source, consent_text_version, updated_at from communication_preferences where member_id = $1 and category = 'promotional' and channel in ('email', 'sms')", [memberId]);
  const view = (channel: "email" | "sms"): ConsentView => {
    const row = prefs.rows.find((r) => r.channel === channel);
    const addr = channel === "email" ? member.email : member.phone;
    return {
      status: row?.status ?? "unknown", source: row?.source ?? null, textVersion: row?.consent_text_version ?? null, updatedAt: row?.updated_at ?? null,
      hasAddress: Boolean(addr?.trim()), maskedAddress: channel === "email" ? maskEmail(member.email) : maskPhone(member.phone),
    };
  };
  const loc = await tx.query<{ id: string; name: string }>("select id, name from locations where is_active order by name");
  return { email: view("email"), sms: view("sms"), preferredStudioId: member.preferred_location_id, studios: loc.rows };
}

export type ConsentResult =
  | { ok: true; status: ConsentStatus; /** Opted in, but a bounce/complaint suppression still blocks this address until the studio resolves it. */ blockedByHardSuppression: boolean }
  | { ok: false; error: "no_address" | "forbidden" };

/**
 * Records the member's explicit promotional opt-in / opt-out for one channel.
 *  1. The preference write runs as the MEMBER (RLS policy member_manage_own), so it can only ever touch
 *     that member's own row, and records source 'member_portal' plus the wording version shown.
 *  2. The shared consent helpers then keep the suppression list coherent: opting out also suppresses
 *     the current address; opting back in lifts only the suppression the member's own unsubscribe made
 *     (bounces and complaints are never lifted here).
 *  3. The audit entry is written by the trusted context (members cannot insert audit rows).
 */
export async function updateConsent(db: Database, input: {
  organizationId: string; memberId: string; channel: "email" | "sms"; status: "opted_in" | "opted_out"; now?: Date;
}): Promise<ConsentResult> {
  const now = input.now ?? new Date();
  const actor: Actor = { kind: "member", memberId: input.memberId };
  let outcome: "ok" | "no_address";
  try {
    outcome = await withActor(db, actor, async (tx) => {
      if (input.status === "opted_in") {
        const m = await tx.query<{ email: string | null; phone: string | null }>("select email, phone from members where id = $1", [input.memberId]);
        const addr = input.channel === "email" ? m.rows[0]?.email : m.rows[0]?.phone;
        if (!addr?.trim()) return "no_address" as const;
      }
      await tx.query(
        `insert into communication_preferences (organization_id, member_id, channel, category, status, source, consent_text_version, updated_at)
         values ($1, $2, $3, 'promotional', $4, 'member_portal', $5, $6)
         on conflict (organization_id, member_id, channel, category)
         do update set status = excluded.status, source = excluded.source, consent_text_version = excluded.consent_text_version, updated_at = excluded.updated_at`,
        [input.organizationId, input.memberId, input.channel, input.status, CONSENT_TEXT_VERSION, now.toISOString()]);
      return "ok" as const;
    });
  } catch (err) {
    if ((err as { code?: string }).code === "42501") return { ok: false, error: "forbidden" };
    throw err;
  }
  if (outcome === "no_address") return { ok: false, error: "no_address" };

  let blocked = false;
  if (input.status === "opted_in") {
    const r = await optInMember(db, { organizationId: input.organizationId, memberId: input.memberId, channel: input.channel, source: "member_portal", consentTextVersion: CONSENT_TEXT_VERSION, actor });
    blocked = r.status === "opted_in" && r.blockedByHardSuppression;
  } else {
    await unsubscribeMember(db, { organizationId: input.organizationId, memberId: input.memberId, channel: input.channel, source: "member_portal", reason: "unsubscribe", actor });
  }
  await audit(db, {
    organizationId: input.organizationId, actor, action: "consent.updated", entityType: "communication_preferences", entityId: input.memberId,
    metadata: { channel: input.channel, category: "promotional", status: input.status, consent_text_version: CONSENT_TEXT_VERSION, source: "member_portal", blocked_by_hard_suppression: blocked },
  });
  return { ok: true, status: input.status, blockedByHardSuppression: blocked };
}

/**
 * Members have no UPDATE grant on `members`, so the preferred studio is set by this narrowly scoped
 * SYSTEM statement: it changes ONLY preferred_location_id, ONLY for the given member, and only to a
 * studio of the SAME organization (or clears it).
 */
export async function setPreferredStudio(db: Database, input: { organizationId: string; memberId: string; locationId: string | null }): Promise<{ ok: boolean }> {
  const res = await db.query<{ id: string }>(
    `update members m set preferred_location_id = $3::uuid
      where m.id = $2 and m.organization_id = $1
        and ($3::uuid is null or exists (select 1 from locations l where l.id = $3::uuid and l.organization_id = $1 and l.is_active))
      returning m.id`,
    [input.organizationId, input.memberId, input.locationId]);
  if (!res.rows[0]) return { ok: false };
  await audit(db, {
    organizationId: input.organizationId, actor: { kind: "member", memberId: input.memberId }, action: "member.preferred_studio_updated",
    entityType: "member", entityId: input.memberId, metadata: { location_id: input.locationId },
  });
  return { ok: true };
}

// ===========================================================================
// Public enrollment (account-enumeration resistant)
// ===========================================================================

export const ENROLL_GENERIC_MESSAGE = "If we found a matching record we've sent a secure link to the email on file.";
export const SECURE_LINK_TTL_SECONDS = 60 * 60;
/** Repeat requests inside this window do not send a second email (the first link is still valid). */
const LINK_DEDUPE_MS = 10 * 60_000;
export const ENROLL_RATE_LIMITS = {
  ip: { limit: 10, windowMs: 15 * 60_000 },
  email: { limit: 3, windowMs: 60 * 60_000 },
} as const;

export const enrollInputSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Unknown studio"),
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address").max(254)),
  phoneLast4: z.string().trim().regex(/^\d{4}$/, "Enter exactly 4 digits"),
  acceptedTerms: z.literal(true, { error: "Please accept the loyalty program terms" }),
});

export type EnrollResult =
  | { status: "invalid"; errors: { slug?: string; email?: string; phoneLast4?: string; acceptedTerms?: string } }
  | { status: "rate_limited"; retryAfterSeconds: number }
  /** Identical for a match, no match and a wrong phone. `demoLink` exists ONLY in demonstration deployments. */
  | { status: "accepted"; message: string; demoLink?: string };

export interface EnrollInput {
  slug: string;
  email: string;
  phoneLast4: string;
  acceptedTerms: boolean;
  /** Client address for rate limiting (never stored). */
  ip: string;
  now?: Date;
  /** Mints the bearer link token: pass issueMemberLinkToken from lib/auth/session. */
  issueLink: (memberId: string, organizationId: string, ttlSeconds: number) => string;
  /** Origin for the emailed link. Must come from configuration, NEVER from the request Host header. */
  appUrl: string;
  /** Provider used for the transactional email. Defaults to the process-wide (mock) email provider. */
  provider?: MessageProvider;
  /** Allow the demonstration panel (link that WOULD have been emailed). Honoured only for demo organizations. */
  exposeDemoLink?: boolean;
  /** Real (non-mock) providers send only when explicitly enabled. */
  liveMessagingEnabled?: boolean;
}

interface OrgRow { id: string; name: string; slug: string; is_demo: boolean; branding: unknown; messaging_config: unknown }

async function orgBySlug(db: Queryable, slug: string): Promise<OrgRow | null> {
  const { rows } = await db.query<OrgRow>(
    `select o.id, o.name, o.slug, o.is_demo, s.branding, s.messaging_config
       from organizations o join organization_settings s on s.organization_id = o.id
      where o.slug = $1 and o.status = 'active'`, [slug]);
  return rows[0] ?? null;
}

const NIL = "00000000-0000-0000-0000-000000000000";

/**
 * Anti-enumeration: the unmatched path performs the same shape of work as the matched path (token
 * signing, the same lookups, an insert that writes nothing) so response time does not reveal whether a
 * record exists. The action additionally pads every response to a minimum duration.
 */
async function dummyWork(db: Queryable, input: EnrollInput, now: Date) {
  input.issueLink(NIL, NIL, SECURE_LINK_TTL_SECONDS);
  await db.query("select id from loyalty_programs where organization_id = $1 and status = 'active'", [NIL]);
  await db.query("select id from loyalty_accounts where member_id = $1", [NIL]);
  await db.query(
    `insert into notifications (organization_id, member_id, channel, kind, status, provider, template_key, template_version, idempotency_key, scheduled_for)
     select $1::uuid, $1::uuid, 'email', 'transactional', 'queued', 'mock', 'member_secure_link', 1, $2, $3::timestamptz where false`,
    [NIL, `dummy:${now.getTime()}`, now.toISOString()]);
  sha256(`${now.getTime()}`);
}

/**
 * Public enrollment / secure-link request.
 *
 * Identity check = email on file (case-insensitive) + last 4 digits of the phone on file. Security does
 * not rest on those four digits: the link is only ever EMAILED to the address on file, so someone who
 * guesses correctly gains nothing but a message in the member's own inbox. Rate limits (per client and
 * per email) stop the form being used to spam a member. The response is the same generic message in
 * every case (match, unknown email, wrong phone, unknown studio).
 */
export async function enrollByIdentity(db: Database, input: EnrollInput): Promise<EnrollResult> {
  const now = input.now ?? new Date();
  const parsed = enrollInputSchema.safeParse({ slug: input.slug, email: input.email, phoneLast4: input.phoneLast4, acceptedTerms: input.acceptedTerms });
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) errors[String(issue.path[0] ?? "form")] ??= issue.message;
    return { status: "invalid", errors };
  }
  const { slug, email, phoneLast4: given } = parsed.data;

  // Limits are consumed whether or not the identity matches, so they reveal nothing about accounts.
  const ip = rateLimit(`enroll:ip:${input.ip.slice(0, 64)}`, ENROLL_RATE_LIMITS.ip.limit, ENROLL_RATE_LIMITS.ip.windowMs, now.getTime());
  const em = rateLimit(`enroll:email:${slug}:${sha256(email)}`, ENROLL_RATE_LIMITS.email.limit, ENROLL_RATE_LIMITS.email.windowMs, now.getTime());
  if (!ip.allowed || !em.allowed) return { status: "rate_limited", retryAfterSeconds: Math.max(ip.allowed ? 0 : ip.retryAfterSeconds, em.allowed ? 0 : em.retryAfterSeconds, 1) };

  const org = await orgBySlug(db, slug);
  const { rows: candidates } = await db.query<{ id: string; first_name: string; email: string | null; phone: string | null }>(
    "select id, first_name, email, phone from members where organization_id = $1 and lower(email) = $2 order by created_at, id limit 5",
    [org?.id ?? NIL, email]);
  // Compare every candidate in constant time (and at least once, even with none).
  const matches = candidates.filter((c) => safeEqual(phoneLast4(c.phone) ?? "----", given));
  void safeEqual("----", given);
  // Several members sharing one email AND last-4 is ambiguous: do not guess whose card to open.
  const target = org && matches.length === 1 ? matches[0] : null;

  let demoLink: string | undefined;
  let delivered = false;
  if (org && target) {
    try {
      const out = await deliverSecureLink(db, { org, member: target, email, input, now });
      delivered = true;
      if (input.exposeDemoLink && org.is_demo) demoLink = out.path;
    } catch (err) {
      if (!(err instanceof LoyaltyError)) throw err; // e.g. the studio has no active program: same silent outcome
    }
  }
  if (!delivered) await dummyWork(db, input, now);
  return demoLink ? { status: "accepted", message: ENROLL_GENERIC_MESSAGE, demoLink } : { status: "accepted", message: ENROLL_GENERIC_MESSAGE };
}

async function deliverSecureLink(
  db: Database,
  c: { org: OrgRow; member: { id: string; first_name: string }; email: string; input: EnrollInput; now: Date },
): Promise<{ path: string }> {
  const { org, member, input, now } = c;
  const messaging = mergeConfig(DEFAULT_MESSAGING_CONFIG, org.messaging_config);
  const branding = mergeConfig(DEFAULT_BRANDING, org.branding);

  // Idempotent enrolment. Stamps accrue from enrolment forward: nothing historical is awarded here.
  const { created } = await db.transaction((tx) => enrollMember(tx, { organizationId: org.id, memberId: member.id, now }));

  const token = input.issueLink(member.id, org.id, SECURE_LINK_TTL_SECONDS);
  const path = `/member/access/${token}`;
  const provider = input.provider ?? getProviders().email;
  const idem = `member-link:${member.id}:${Math.floor(now.getTime() / LINK_DEDUPE_MS)}`;
  const ins = await db.query<{ id: string }>(
    `insert into notifications (organization_id, member_id, channel, kind, status, provider, template_key, template_version, idempotency_key, scheduled_for)
     values ($1, $2, 'email', 'transactional', 'queued', $3, 'member_secure_link', 1, $4, $5)
     on conflict (organization_id, idempotency_key) do nothing returning id`,
    [org.id, member.id, provider.mode === "mock" ? "mock" : provider.name, idem, now.toISOString()]);
  const notificationId = ins.rows[0]?.id ?? null;

  if (notificationId) {
    const supp = await db.query(
      "select 1 from suppression_lists where organization_id = $1 and channel = 'email' and address_hash = $2 and reason in ('bounce', 'complaint')",
      [org.id, sha256(c.email)]);
    // Transactional: marketing consent is not required, but hard bounces/complaints are honoured.
    const policy = evaluateSendPolicy({
      channel: "email", kind: "transactional", hasAddress: true, consent: "unknown", suppressed: supp.rows.length > 0,
      recentPromotional: [], now, tz: "UTC", cfg: messaging,
    });
    const finish = (status: string, extra: { providerId?: string; reason?: string; error?: string } = {}) =>
      db.query(
        `update notifications set status = $2, provider_message_id = $3, suppression_reason = $4, error = $5, attempts = attempts + 1,
                sent_at = case when $2 = 'sent' then $6::timestamptz else sent_at end where id = $1`,
        [notificationId, status, extra.providerId ?? null, extra.reason ?? null, extra.error ?? null, now.toISOString()]);
    if (!policy.allowed) await finish("suppressed", { reason: policy.reasons[0] });
    else if (provider.mode === "live" && !input.liveMessagingEnabled) await finish("suppressed", { reason: "live_sending_disabled" });
    else {
      const mins = Math.round(SECURE_LINK_TTL_SECONDS / 60);
      const body = appendFooter("email",
        `Hi ${member.first_name}, here is your secure link to your ${branding.name} loyalty card: ${input.appUrl.replace(/\/$/, "")}${path}\n\n` +
        `It works for ${mins} minutes. If you didn't ask for it, you can ignore this email: nobody can open your card without it.`,
        { businessName: branding.name, mailingAddress: messaging.business.mailingAddress, supportEmail: branding.supportEmail || messaging.business.supportEmail });
      try {
        const sent = await provider.send({ channel: "email", to: c.email, subject: `Your secure link to ${branding.name}`, body, idempotencyKey: `${org.id}:${idem}` });
        await finish("sent", { providerId: sent.providerMessageId });
      } catch {
        await finish("failed", { error: "send_failed" }); // never record the address or body
      }
    }
  }
  await audit(db, {
    organizationId: org.id, actor: SYSTEM, action: "member.secure_link_requested", entityType: "member", entityId: member.id,
    metadata: { via: "enroll_form", notification_id: notificationId, enrolled_now: created, terms_accepted: true },
  });
  return { path };
}

// ---------------------------------------------------------------------------
// Public enrollment page data
// ---------------------------------------------------------------------------

export interface EnrollPageData {
  org: { id: string; name: string; slug: string; isDemo: boolean; branding: OrgBranding };
  program: {
    name: string; cycleLength: number; stampsPerClass: number; terms: string | null; eligibility: string[];
    /** When enabled, classes since the cutoff (yyyy-mm-dd) may be credited as described in the terms. */
    historicalCreditCutoff: string | null;
    rewards: { id: string; name: string; description: string | null; rewardType: string; milestoneStamps: number; repeatEachCycle: boolean; expirationDays: number | null; terms: string | null }[];
  } | null;
}

export function describeEligibility(e: Record<string, unknown> | null | undefined, studios: Map<string, string>): string[] {
  const out: string[] = [];
  if (!e) return out;
  const list = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);
  if (list(e.membership_types).length) out.push(`Membership types: ${list(e.membership_types).map((t) => t.replace(/_/g, " ")).join(", ")}`);
  if (list(e.location_ids).length) out.push(`Studios: ${list(e.location_ids).map((id) => studios.get(id) ?? "selected studio").join(", ")}`);
  if (list(e.class_type_ids).length) out.push("Selected class types only");
  if (list(e.booking_channels).length) out.push(`Booked through: ${list(e.booking_channels).join(", ")}`);
  return out;
}

export async function loadEnrollPage(db: Database, slug: string): Promise<EnrollPageData | null> {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) return null;
  const org = await orgBySlug(db, slug);
  if (!org) return null;
  const base: EnrollPageData["org"] = { id: org.id, name: org.name, slug: org.slug, isDemo: org.is_demo, branding: mergeConfig(DEFAULT_BRANDING, org.branding) };
  const prog = await db.query<{ id: string; name: string; cycle_length: number; stamps_per_class: number; terms: string | null; eligibility: Record<string, unknown>; credit_cutoff: string | null }>(
    `select id, name, cycle_length, stamps_per_class, terms, eligibility,
            case when historical_credit_enabled then historical_credit_cutoff::text end as credit_cutoff
       from loyalty_programs where organization_id = $1 and status = 'active'`, [org.id]);
  const p = prog.rows[0];
  if (!p) return { org: base, program: null };
  const rules = await db.query<{ id: string; name: string; description: string | null; reward_type: string; milestone_stamps: number; repeat_each_cycle: boolean; expiration_days: number | null; terms: string | null }>(
    `select id, name, description, reward_type, milestone_stamps, repeat_each_cycle, expiration_days, terms
       from reward_rules where organization_id = $1 and program_id = $2 and is_active order by milestone_stamps, name`, [org.id, p.id]);
  const loc = await db.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1", [org.id]);
  return {
    org: base,
    program: {
      name: p.name, cycleLength: p.cycle_length, stampsPerClass: p.stamps_per_class, terms: p.terms, historicalCreditCutoff: p.credit_cutoff,
      eligibility: describeEligibility(p.eligibility, new Map(loc.rows.map((l) => [l.id, l.name] as const))),
      rewards: rules.rows.map((r) => ({ id: r.id, name: r.name, description: r.description, rewardType: r.reward_type, milestoneStamps: r.milestone_stamps, repeatEachCycle: r.repeat_each_cycle, expirationDays: r.expiration_days, terms: r.terms })),
    },
  };
}

// ===========================================================================
// Sessions: secure-link exchange and demonstration sign-in
// ===========================================================================

/** Confirms the member and organization named by a verified link token still exist (and the org is active). */
export async function confirmMemberForAccess(db: Queryable, memberId: string, organizationId: string): Promise<{ firstName: string } | null> {
  if (!z.uuid().safeParse(memberId).success || !z.uuid().safeParse(organizationId).success) return null;
  const { rows } = await db.query<{ first_name: string }>(
    `select m.first_name from members m join organizations o on o.id = m.organization_id and o.status = 'active'
      where m.id = $1 and m.organization_id = $2`, [memberId, organizationId]);
  return rows[0] ? { firstName: rows[0].first_name } : null;
}

export interface DemoMember { id: string; name: string; lifetimeStamps: number; cycleLength: number; rewardsReady: number }

/** Picks `n` members spread across the progress range (so the demo shows beginners through full cards). */
export function pickDemoSpread<T extends { id: string; lifetimeStamps: number; rewardsReady: number }>(sortedDesc: T[], n: number): T[] {
  if (sortedDesc.length <= n) return sortedDesc.slice();
  const picks: T[] = [];
  const seen = new Set<string>();
  for (let k = 0; k < n; k++) {
    const idx = Math.round((k / (n - 1)) * (sortedDesc.length - 1));
    const row = sortedDesc[idx];
    if (!seen.has(row.id)) { seen.add(row.id); picks.push(row); }
  }
  // make sure at least one demo member has a reward ready to show at the desk
  if (!picks.some((p) => p.rewardsReady > 0)) {
    const ready = sortedDesc.find((r) => r.rewardsReady > 0 && !seen.has(r.id));
    if (ready) picks[Math.floor(picks.length / 2)] = ready;
  }
  return picks.sort((a, b) => b.lifetimeStamps - a.lifetimeStamps);
}

/** DEMO ONLY: enrolled, synthetic members of demonstration organizations. Callers must gate on demo mode. */
export async function listDemoMembers(db: Queryable, n = 6): Promise<DemoMember[]> {
  const { rows } = await db.query<{ id: string; first_name: string; last_name: string; lifetime_stamps: number; cycle_length: number; ready: number }>(
    `select m.id, m.first_name, m.last_name, a.lifetime_stamps, p.cycle_length,
            (select count(*)::int from issued_rewards ir where ir.member_id = m.id and ir.status = 'available'
                and (ir.expires_at is null or ir.expires_at > now())) as ready
       from loyalty_accounts a
       join members m on m.id = a.member_id and m.organization_id = a.organization_id
       join organizations o on o.id = a.organization_id
       join loyalty_programs p on p.id = a.program_id and p.status = 'active'
      where o.is_demo and o.status = 'active' and m.is_demo and a.status = 'active'
      order by a.lifetime_stamps desc, m.id limit 3000`);
  return pickDemoSpread(rows.map((r) => ({ id: r.id, name: `${r.first_name} ${r.last_name}`.trim(), lifetimeStamps: r.lifetime_stamps, cycleLength: r.cycle_length, rewardsReady: r.ready })), n);
}

/** DEMO ONLY: resolves a synthetic, enrolled member of a demonstration organization (never a real member). */
export async function resolveDemoMember(db: Queryable, memberId: string): Promise<{ memberId: string; organizationId: string } | null> {
  if (!z.uuid().safeParse(memberId).success) return null;
  const { rows } = await db.query<{ id: string; organization_id: string }>(
    `select m.id, m.organization_id from members m join organizations o on o.id = m.organization_id
       join loyalty_accounts a on a.member_id = m.id
      where m.id = $1 and m.is_demo and o.is_demo and o.status = 'active' and a.status = 'active'`, [memberId]);
  return rows[0] ? { memberId: rows[0].id, organizationId: rows[0].organization_id } : null;
}

/** Slug of a demonstration organization (for the signed-out page's enrollment link in demo mode). */
export async function demoOrgSlug(db: Queryable): Promise<string | null> {
  const { rows } = await db.query<{ slug: string }>("select slug from organizations where is_demo and status = 'active' order by created_at limit 1");
  return rows[0]?.slug ?? null;
}
