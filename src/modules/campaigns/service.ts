import type { Database, Queryable } from "@/lib/database/types";
import { SYSTEM, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { DEFAULT_COST_CONFIG, mergeConfig, type CostConfig, type OccupancyConfig } from "@/config/defaults";
import { addDays, addHours, formatLocal, hoursBetween, localParts, startOfLocalDay } from "@/lib/time";
import { isAllowedBookingUrl, withCampaignParams } from "@/lib/security/urls";
import { signToken } from "@/lib/security/crypto";
import { logger } from "@/lib/logging/logger";
import { loadOccupancyConfig, upcomingClasses } from "@/modules/occupancy/service";
import { ProviderError, type ProviderSet } from "@/modules/notifications/providers";
import { resolveProviders } from "@/modules/notifications/resolve";
import { evaluateSendPolicy, nextAllowedSendTime, type Channel } from "@/modules/notifications/policy";
import { appendFooter, DEFAULT_TEMPLATES, renderTemplate, TemplateRenderError, type TemplateVariable } from "@/modules/notifications/templates";
import { loadClassFacts, loadMemberContexts, loadMessagingContext, type ClassFacts } from "./context";
import { WIN_BACK_PRESETS } from "./schemas";
import {
  classStopReason, evaluateRecipient, freedSpotFit, holdoutBucket, invitationBudget, isHoldout, isQuiet,
  type ExclusionReason, type MemberContext,
} from "./eligibility";

/** Members with a confirmed booking in another class that overlaps this one in time. */
async function membersBookedAtTheSameTime(q: Queryable, organizationId: string, classId: string): Promise<Set<string>> {
  const { rows } = await q.query<{ member_id: string }>(
    `select distinct r.member_id from reservations r join classes other on other.id = r.class_id join classes t on t.id = $2
      where r.organization_id = $1 and r.status = 'confirmed' and other.id <> t.id and other.status = 'scheduled'
        and other.starts_at < t.ends_at and other.ends_at > t.starts_at`, [organizationId, classId]);
  return new Set(rows.map((r) => r.member_id));
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

export type CampaignStatus = "draft" | "pending_approval" | "approved" | "scheduled" | "running" | "paused" | "completed" | "canceled" | "failed";

const TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  draft: ["pending_approval", "canceled"],
  pending_approval: ["approved", "draft", "canceled"],
  approved: ["scheduled", "running", "canceled"],
  scheduled: ["running", "paused", "canceled"],
  running: ["paused", "completed", "canceled", "failed"],
  paused: ["running", "canceled"],
  completed: [],
  canceled: [],
  failed: [],
};

export class CampaignError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

/**
 * Quiet-class thresholds are about filling a class toward a target. Other objectives stop for different reasons:
 *  - win-back invites to any class that still has room;
 *  - a freed spot is ONE spot in a class that is otherwise full, so the occupancy target and the "at least N open
 *    spots" rule do not apply. Only a canceled or started class, too little notice, or a full class stops it.
 */
export function stopConfigFor(objective: string, occ: OccupancyConfig): OccupancyConfig {
  if (objective === "win_back") return { ...occ, targetOccupancy: 1 };
  if (objective === "last_minute_vacancy") return { ...occ, targetOccupancy: 1, minOpenSpots: 1, minNoticeHours: occ.freedSpot.minNoticeHours };
  return occ;
}

export const canTransition = (from: CampaignStatus, to: CampaignStatus) => TRANSITIONS[from].includes(to);

export interface CampaignRow {
  id: string;
  organization_id: string;
  name: string;
  objective: "quiet_class" | "win_back" | "intro_conversion" | "referral" | "last_minute_vacancy" | "custom";
  status: CampaignStatus;
  location_ids: string[];
  channels: Channel[];
  trigger_rule: Record<string, unknown>;
  segment: Record<string, unknown>;
  incentive: { type?: string; multiplier?: number; expected_conversion_rate?: number; promotion_id?: string };
  template_key: string | null;
  target_class_id: string | null;
  promotion_id: string | null;
  holdout_pct: number;
  budget_cents: number | null;
  estimated_reward_cost_cents: number;
  estimated_delivery_cost_cents: number;
  scheduled_at: Date | null;
  rules_version: number;
}

export async function getCampaign(q: Queryable, organizationId: string, id: string): Promise<CampaignRow | null> {
  const { rows } = await q.query<CampaignRow>("select * from campaigns where id = $1 and organization_id = $2", [id, organizationId]);
  return rows[0] ?? null;
}

export async function transitionCampaign(
  tx: Queryable, input: { organizationId: string; campaignId: string; to: CampaignStatus; actor: Actor; reason?: string },
): Promise<CampaignRow> {
  const c = await tx.query<CampaignRow>("select * from campaigns where id = $1 and organization_id = $2 for update", [input.campaignId, input.organizationId]);
  const cur = c.rows[0];
  if (!cur) throw new CampaignError("not_found", "Campaign not found");
  if (!canTransition(cur.status, input.to)) throw new CampaignError("invalid_transition", `Cannot move a ${cur.status} campaign to ${input.to}`);
  const approving = input.to === "approved";
  await tx.query(
    `update campaigns set status = $3, stopped_reason = case when $3 in ('canceled', 'failed', 'paused') then $4 else stopped_reason end,
            approved_by = case when $5::uuid is not null then $5::uuid else approved_by end,
            approved_at = case when $5::uuid is not null then now() else approved_at end where id = $1 and organization_id = $2`,
    [input.campaignId, input.organizationId, input.to, input.reason ?? null, approving && input.actor.kind === "staff" ? input.actor.userId : null]);
  if (input.to === "canceled") {
    // Stopping prevents NEW messages. Promotion enrollments (promises already made) are untouched.
    await tx.query(
      `update notifications set status = 'suppressed', suppression_reason = 'campaign_canceled'
        where campaign_id = $1 and organization_id = $2 and status = 'queued'`, [input.campaignId, input.organizationId]);
    await tx.query(
      "update campaign_recipients set status = 'excluded', exclusion_reason = 'campaign_canceled' where campaign_id = $1 and status in ('eligible', 'queued')", [input.campaignId]);
  }
  await audit(tx, { organizationId: input.organizationId, actor: input.actor, action: `campaign.${input.to}`, entityType: "campaign", entityId: input.campaignId, metadata: { from: cur.status } });
  return { ...cur, status: input.to };
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

export interface NewCampaign {
  organizationId: string;
  name: string;
  objective: CampaignRow["objective"];
  locationIds?: string[];
  channels?: Channel[];
  triggerRule?: Record<string, unknown>;
  segment?: Record<string, unknown>;
  incentive?: CampaignRow["incentive"];
  templateKey?: string;
  targetClassId?: string | null;
  holdoutPct?: number;
  scheduledAt?: Date | null;
  createdBy?: string | null;
  status?: CampaignStatus;
}

export async function createCampaign(tx: Queryable, c: NewCampaign): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `insert into campaigns (organization_id, name, objective, status, location_ids, channels, trigger_rule, segment, incentive, template_key,
                            target_class_id, holdout_pct, scheduled_at, created_by)
     values ($1,$2,$3,$4,$5::uuid[],$6::text[],$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14) returning id`,
    [c.organizationId, c.name, c.objective, c.status ?? "draft", c.locationIds ?? [], c.channels ?? ["email"], JSON.stringify(c.triggerRule ?? {}),
      JSON.stringify(c.segment ?? {}), JSON.stringify(c.incentive ?? {}), c.templateKey ?? c.objective, c.targetClassId ?? null, c.holdoutPct ?? 10,
      c.scheduledAt?.toISOString() ?? null, c.createdBy ?? null]);
  const id = rows[0].id;
  await snapshotRules(tx, c.organizationId, id, 1, { ...c, organizationId: undefined }, c.createdBy ?? null);
  return id;
}

async function snapshotRules(tx: Queryable, orgId: string, campaignId: string, version: number, rules: unknown, by: string | null) {
  await tx.query(
    "insert into campaign_rules (organization_id, campaign_id, version, rules, created_by) values ($1,$2,$3,$4::jsonb,$5) on conflict (campaign_id, version) do nothing",
    [orgId, campaignId, version, JSON.stringify(rules), by]);
}

// ---------------------------------------------------------------------------
// Recipient building (preview) with explanations
// ---------------------------------------------------------------------------

export interface RecipientPreview {
  eligible: number;
  holdout: number;
  excluded: number;
  excludedByReason: Partial<Record<ExclusionReason, number>>;
  estimatedDeliveryCostCents: number;
  estimatedRewardCostCents: number;
  /** Plain text explaining the estimate and its assumptions. */
  estimateNote: string;
  skippedIrrelevant: number;
}

const MIN_RELEVANCE = 3; // at least "preferred studio" for a location-bound promotion

function costPerChannel(cost: CostConfig, ch: Channel): number {
  return ch === "sms" ? cost.smsUnitCostCents : ch === "email" ? cost.emailUnitCostCents : 0;
}

async function rewardCostPerStamp(q: Queryable, orgId: string): Promise<number> {
  const { rows } = await q.query<{ cycle: number; total: number }>(
    `select p.cycle_length as cycle, coalesce(sum(r.fulfillment_cost_cents) filter (where r.is_active), 0)::int as total
       from loyalty_programs p left join reward_rules r on r.program_id = p.id
      where p.organization_id = $1 and p.status = 'active' group by p.cycle_length`, [orgId]);
  return rows[0] ? rows[0].total / rows[0].cycle : 0;
}

/**
 * Computes (and persists) the recipient list for a campaign: who will be messaged, who is
 * withheld as a holdout, and every exclusion with its reason. Safe to re-run until messages
 * are queued; rows already queued/sent are preserved.
 */
export async function buildCampaignRecipients(db: Database, input: { organizationId: string; campaignId: string; now?: Date }): Promise<RecipientPreview> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const campaign = await getCampaign(db, org, input.campaignId);
  if (!campaign) throw new CampaignError("not_found", "Campaign not found");
  if (!["draft", "pending_approval", "approved", "scheduled", "running"].includes(campaign.status))
    throw new CampaignError("not_buildable", `Cannot build recipients for a ${campaign.status} campaign`);

  const { cfg: msg, tz } = await loadMessagingContext(db, org);
  const { cfg: occ } = await loadOccupancyConfig(db, org);
  const costCfg = await loadCostConfig(db, org);
  const contexts = await loadMemberContexts(db, {
    organizationId: org, now, campaignId: campaign.id, priorities: msg.campaignPriority, objectivePriority: msg.campaignPriority[campaign.objective] ?? 9,
  });

  type Row = { memberId: string; status: "eligible" | "excluded" | "holdout"; reason: string | null; classId: string | null; explanation: unknown; channel: Channel | null };
  const rows: Row[] = [];
  let skippedIrrelevant = 0;

  if (campaign.objective === "quiet_class" || campaign.objective === "last_minute_vacancy") {
    if (!campaign.target_class_id) throw new CampaignError("no_target", "This campaign needs a target class");
    const facts = await loadClassFacts(db, org, campaign.target_class_id);
    if (!facts) throw new CampaignError("not_found", "Target class not found");
    const classCfg = stopConfigFor(campaign.objective, occ);
    const stop = classStopReason({ status: facts.status, hoursUntilStart: hoursBetween(now, facts.startsAt), bookable: facts.bookable, confirmed: facts.confirmed }, classCfg);
    if (stop) throw new CampaignError(stop, `This class cannot be promoted right now (${stop.replace(/_/g, " ")})`);
    const freed = campaign.objective === "last_minute_vacancy";
    if (freed && facts.waitlisted > 0) throw new CampaignError("class_has_waitlist", "This class has a waitlist: waitlisted members get a freed spot first");
    // A freed spot is one seat in a short window: members who are already booked into something that overlaps cannot take it.
    const conflicts = freed ? await membersBookedAtTheSameTime(db, org, facts.classId) : new Set<string>();
    const target = { classId: facts.classId, locationId: facts.locationId, startsAt: facts.startsAt, instructorId: facts.instructorId, hasReservation: (id: string) => facts.reservedMemberIds.has(id),
      hasCanceled: freed ? (id: string) => facts.canceledMemberIds.has(id) : undefined, hasConflict: freed ? (id: string) => conflicts.has(id) : undefined };
    // Quiet-class ranking: any member near the studio is a candidate. Freed spot: only members who would plausibly come (see freedSpotFit).
    const scored = contexts.map((ctx) => {
      const ev = evaluateRecipient(ctx, { channels: campaign.channels, requireBookable: true, target, excludeUpcomingBookings: false }, now, tz, msg);
      const fit = freed ? freedSpotFit(ctx, target, tz) : null;
      return { ctx, ev, relevance: fit ? fit.score : ev.relevance, signals: fit ? fit.signals : ev.signals, qualifies: fit ? fit.qualifies : ev.relevance >= MIN_RELEVANCE };
    });
    // Over-inviting is safe for a freed spot because invitations go out in waves and stop the moment the spot is taken.
    const budget = invitationBudget(facts, classCfg, freed ? 6 : 4);
    const eligible = scored.filter((s) => s.ev.eligible && s.qualifies)
      .sort((a, b) => b.relevance - a.relevance || a.ctx.memberId.localeCompare(b.ctx.memberId));
    const chosen = new Set(eligible.slice(0, budget).map((s) => s.ctx.memberId));
    const rankOf = new Map(eligible.slice(0, budget).map((s, i) => [s.ctx.memberId, i] as const));
    const waveSize = Math.max(1, occ.freedSpot.waveSize);
    for (const s of scored) {
      const rank = rankOf.get(s.ctx.memberId);
      const wave = freed && rank !== undefined ? { rank: rank + 1, wave: Math.floor(rank / waveSize) + 1 } : {};
      const base = { memberId: s.ctx.memberId, classId: facts.classId, channel: s.ev.channel, explanation: { signals: s.signals, relevance: s.relevance, reasons: s.ev.reasons, ...wave } };
      if (s.ev.eligible && s.qualifies) {
        if (chosen.has(s.ctx.memberId)) rows.push({ ...base, status: isHoldout(campaign.id, s.ctx.memberId, campaign.holdout_pct) ? "holdout" : "eligible", reason: null });
        else rows.push({ ...base, status: "excluded", reason: "below_ranking_cutoff" });
      } else if (s.qualifies || s.ctx.excluded) rows.push({ ...base, status: "excluded", reason: s.ev.reasons[0] ?? "below_ranking_cutoff" });
      else skippedIrrelevant++;
    }
  } else if (campaign.objective === "win_back") {
    const trig = campaign.trigger_rule as { kind?: string; days?: number; maxDays?: number };
    const classes = (await upcomingClasses(db, { organizationId: org, now, withinHours: 72 }))
      .filter((c) => hoursBetween(now, c.startsAt) >= occ.minNoticeHours && c.remaining >= occ.minOpenSpots && c.fillPct < occ.targetOccupancy
        && (campaign.location_ids.length === 0 || campaign.location_ids.includes(c.locationId)));
    const reserved = await db.query<{ class_id: string; member_id: string }>(
      "select class_id, member_id from reservations where class_id = any($1::uuid[]) and status in ('confirmed', 'waitlisted')", [classes.map((c) => c.classId)]);
    const reservedSet = new Set(reserved.rows.map((r) => `${r.class_id}:${r.member_id}`));
    const instructorOf = await db.query<{ id: string; instructor_id: string | null }>("select id, instructor_id from classes where id = any($1::uuid[])", [classes.map((c) => c.classId)]);
    const instr = new Map(instructorOf.rows.map((r) => [r.id, r.instructor_id] as const));

    for (const ctx of contexts) {
      if (!triggerMet(trig, ctx)) { skippedIrrelevant++; continue; }
      const ev = evaluateRecipient(ctx, { channels: campaign.channels, requireBookable: false, excludeUpcomingBookings: true }, now, tz, msg);
      const best = ctx.profile ? classes
        .filter((c) => !reservedSet.has(`${c.classId}:${ctx.memberId}`))
        .map((c) => {
          const p = localParts(c.startsAt, tz);
          const loc = ctx.preferredLocationId ?? ctx.profile?.preferredLocationId;
          const score = (loc === c.locationId ? 3 : 0) + (ctx.profile!.preferredHours.includes(p.hour) ? 2 : 0) + (ctx.profile!.preferredWeekdays.includes(p.weekday) ? 1 : 0)
            + (instr.get(c.classId) && ctx.profile!.preferredInstructorIds.includes(instr.get(c.classId)!) ? 1 : 0);
          return { c, score };
        })
        .filter((x) => x.score >= MIN_RELEVANCE).sort((a, b) => b.score - a.score || a.c.startsAt.getTime() - b.c.startsAt.getTime())[0] : undefined;
      const reasons = [...ev.reasons, ...(best ? [] : (["no_suitable_class"] as ExclusionReason[]))];
      const base = { memberId: ctx.memberId, channel: ev.channel, classId: best?.c.classId ?? null,
        explanation: { trigger: trig.kind, days_since_last: ctx.daysSinceLast, risk: ctx.riskClass, reasons, match_score: best?.score ?? 0 } };
      if (reasons.length === 0) rows.push({ ...base, status: isHoldout(campaign.id, ctx.memberId, campaign.holdout_pct) ? "holdout" : "eligible", reason: null });
      else rows.push({ ...base, status: "excluded", reason: reasons[0] });
    }
  } else {
    throw new CampaignError("unsupported_objective", `Recipient building for "${campaign.objective}" campaigns is not implemented yet`);
  }

  // Persist: keep rows already progressed (queued/sent/converted); rebuild everything else.
  await db.transaction(async (tx) => {
    await tx.query("delete from campaign_recipients where campaign_id = $1 and status in ('eligible', 'excluded', 'holdout')", [campaign.id]);
    for (const r of rows) {
      await tx.query(
        `insert into campaign_recipients (organization_id, campaign_id, member_id, target_class_id, status, exclusion_reason, explanation, rules_version, evaluated_at)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) on conflict (campaign_id, member_id) do nothing`,
        [org, campaign.id, r.memberId, r.classId, r.status, r.reason, JSON.stringify({ ...(r.explanation as object), channel: r.channel }), campaign.rules_version, now.toISOString()]);
      if (r.status === "eligible" || r.status === "holdout") {
        await tx.query(
          `insert into experiment_assignments (organization_id, campaign_id, member_id, arm, seed) values ($1,$2,$3,$4,$5)
           on conflict (campaign_id, member_id) do nothing`,
          [org, campaign.id, r.memberId, r.status === "holdout" ? "holdout" : "treatment", `fnv1a:${holdoutBucket(campaign.id, r.memberId)}`]);
      }
    }
    const preview = summarize(rows);
    const perStamp = await rewardCostPerStamp(tx, org);
    const mult = campaign.incentive.multiplier ?? 1;
    const conv = campaign.incentive.expected_conversion_rate ?? 0.1;
    const delivery = rows.filter((r) => r.status === "eligible").reduce((s, r) => s + costPerChannel(costCfg, r.channel ?? "email"), 0);
    const reward = Math.ceil(preview.eligible * conv * Math.max(0, mult - 1) * perStamp);
    await tx.query("update campaigns set estimated_delivery_cost_cents = $2, estimated_reward_cost_cents = $3 where id = $1", [campaign.id, delivery, reward]);
    return preview;
  });

  const preview = summarize(rows);
  const perStamp = await rewardCostPerStamp(db, org);
  const mult = campaign.incentive.multiplier ?? 1;
  const conv = campaign.incentive.expected_conversion_rate ?? 0.1;
  return {
    ...preview, skippedIrrelevant,
    estimatedDeliveryCostCents: rows.filter((r) => r.status === "eligible").reduce((s, r) => s + costPerChannel(costCfg, r.channel ?? "email"), 0),
    estimatedRewardCostCents: Math.ceil(preview.eligible * conv * Math.max(0, mult - 1) * perStamp),
    estimateNote: `ESTIMATE, not a forecast: assumes ${Math.round(conv * 100)}% of recipients attend and earn ${Math.max(0, mult - 1)} bonus stamp(s) each, valued at the configured average reward cost per stamp (${Math.round(perStamp)}¢).`,
  };
}

function summarize(rows: { status: string; reason: string | null }[]) {
  const excludedByReason: Partial<Record<ExclusionReason, number>> = {};
  for (const r of rows) if (r.status === "excluded" && r.reason) excludedByReason[r.reason as ExclusionReason] = (excludedByReason[r.reason as ExclusionReason] ?? 0) + 1;
  return {
    eligible: rows.filter((r) => r.status === "eligible").length, holdout: rows.filter((r) => r.status === "holdout").length,
    excluded: rows.filter((r) => r.status === "excluded").length, excludedByReason,
    estimatedDeliveryCostCents: 0, estimatedRewardCostCents: 0, estimateNote: "", skippedIrrelevant: 0,
  };
}

function triggerMet(trig: { kind?: string; days?: number; maxDays?: number }, ctx: MemberContext): boolean {
  switch (trig.kind) {
    case "days_without_attendance": {
      if (ctx.daysSinceLast === null) return false;
      return ctx.daysSinceLast >= (trig.days ?? 14) && ctx.daysSinceLast < (trig.maxDays ?? Infinity);
    }
    case "below_personal_baseline": return ctx.riskClass === "declining" || ctx.riskClass === "at_risk";
    case "membership_recently_canceled": return ctx.membership?.status === "canceled";
    default: return false;
  }
}

export async function loadCostConfig(q: Queryable, orgId: string): Promise<CostConfig> {
  const { rows } = await q.query<{ cost_config: unknown }>("select cost_config from organization_settings where organization_id = $1", [orgId]);
  return mergeConfig(DEFAULT_COST_CONFIG, rows[0]?.cost_config);
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

export async function budgetStatus(q: Queryable, organizationId: string, now: Date) {
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const b = await q.query<{ budget_cents: number; exception_cents: number }>(
    "select budget_cents, exception_cents from campaign_budgets where organization_id = $1 and month = $2", [organizationId, month.toISOString().slice(0, 10)]);
  const spent = await q.query<{ delivery: number; reward_commit: number }>(
    `select (select coalesce(sum(cost_cents), 0)::int from notifications where organization_id = $1 and status in ('sent', 'delivered') and sent_at >= $2 and sent_at < $3) as delivery,
            (select coalesce(sum(estimated_reward_cost_cents), 0)::int from campaigns where organization_id = $1
               and status in ('scheduled', 'running', 'completed') and updated_at >= $2 and updated_at < $3) as reward_commit`,
    [organizationId, month.toISOString(), next.toISOString()]);
  const budget = b.rows[0] ? b.rows[0].budget_cents + b.rows[0].exception_cents : null;
  const used = spent.rows[0].delivery + spent.rows[0].reward_commit;
  return { budgetCents: budget, usedCents: used, remainingCents: budget === null ? null : budget - used, deliveryCents: spent.rows[0].delivery, committedRewardCents: spent.rows[0].reward_commit };
}

// ---------------------------------------------------------------------------
// Queueing
// ---------------------------------------------------------------------------

/**
 * Turns eligible (non-holdout) recipients into queued notifications, idempotently, and
 * starts the campaign. Refuses if the month's budget would be exceeded.
 */
export async function queueCampaign(db: Database, input: { organizationId: string; campaignId: string; actor: Actor; now?: Date }): Promise<{ queued: number }> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const c = await getCampaign(db, org, input.campaignId);
  if (!c) throw new CampaignError("not_found", "Campaign not found");
  if (!["approved", "scheduled", "running"].includes(c.status)) throw new CampaignError("not_approved", "Campaign must be approved before messages are queued");

  const budget = await budgetStatus(db, org, now);
  // Only extra committed spend counts against the budget: this campaign's own estimate was already summed if running.
  const extra = c.status === "running" ? 0 : c.estimated_reward_cost_cents + c.estimated_delivery_cost_cents;
  if (budget.budgetCents !== null && budget.usedCents + extra > budget.budgetCents)
    throw new CampaignError("budget_exceeded", `Monthly campaign budget would be exceeded (${budget.usedCents + extra}¢ > ${budget.budgetCents}¢). An administrator can approve an exception.`);

  const { cfg: msg, tz } = await loadMessagingContext(db, org);
  const providers = await resolveProviders(db, org);
  const start = c.scheduled_at && c.scheduled_at > now ? c.scheduled_at : now;
  const recips = await db.query<{ id: string; member_id: string; target_class_id: string | null; explanation: { channel?: Channel; wave?: number } }>(
    "select id, member_id, target_class_id, explanation from campaign_recipients where campaign_id = $1 and status = 'eligible'", [c.id]);

  // Freed spot: invitations go out in waves. The best-fitting group first, then (only if the spot is still open when each
  // wave's turn comes: dispatch re-checks) the next-best group, until it is too late to book. When little time is left the
  // gap between waves shrinks so more people get a chance before the cutoff; anyone whose turn would fall after it is not invited.
  let waveTime: ((wave: number) => Date | null) | null = null;
  if (c.objective === "last_minute_vacancy") {
    const { cfg: occ } = await loadOccupancyConfig(db, org);
    const facts = c.target_class_id ? await loadClassFacts(db, org, c.target_class_id) : null;
    const cutoff = facts ? addHours(facts.startsAt, -occ.freedSpot.minNoticeHours) : start;
    const waves = Math.max(1, ...recips.rows.map((r) => r.explanation.wave ?? 1));
    const gapMs = Math.min(occ.freedSpot.waveMinutes * 60_000, Math.max(5 * 60_000, Math.max(0, cutoff.getTime() - start.getTime()) / waves));
    waveTime = (wave) => {
      const t = nextAllowedSendTime(new Date(start.getTime() + (wave - 1) * gapMs), tz, msg.quietHours);
      return t.getTime() <= cutoff.getTime() ? t : null;
    };
  }

  let queued = 0;
  await db.transaction(async (tx) => {
    for (const r of recips.rows) {
      const channel = r.explanation.channel ?? c.channels[0];
      const when = waveTime ? waveTime(r.explanation.wave ?? 1) : nextAllowedSendTime(start, tz, msg.quietHours);
      if (!when) {
        await tx.query("update campaign_recipients set status = 'excluded', exclusion_reason = 'no_time_left' where id = $1", [r.id]);
        continue;
      }
      const key = `campaign:${c.id}:member:${r.member_id}:class:${r.target_class_id ?? "none"}:channel:${channel}`;
      const n = await tx.query<{ id: string }>(
        `insert into notifications (organization_id, member_id, campaign_id, channel, kind, status, provider, template_key, rules_version, idempotency_key, scheduled_for)
         values ($1,$2,$3,$4,'promotional','queued',$5,$6,$7,$8,$9) on conflict (organization_id, idempotency_key) do nothing returning id`,
        [org, r.member_id, c.id, channel, providers[channel].name, c.template_key ?? c.objective, c.rules_version, key, when.toISOString()]);
      if (n.rows[0]) {
        queued++;
        await tx.query("update campaign_recipients set status = 'queued', notification_id = $2 where id = $1", [r.id, n.rows[0].id]);
      }
    }
    await ensureCampaignPromotion(tx, c, now);
    const to = c.scheduled_at && c.scheduled_at > now ? "scheduled" : "running";
    if (c.status !== to && canTransition(c.status, to)) await transitionCampaign(tx, { organizationId: org, campaignId: c.id, to, actor: input.actor });
    await audit(tx, { organizationId: org, actor: input.actor, action: "campaign.queued", entityType: "campaign", entityId: c.id, metadata: { queued } });
  });
  return { queued };
}

/**
 * A campaign that offers bonus stamps needs a real, published promotion: otherwise the members we invite
 * would book and attend without ever earning what we promised. Created once per campaign when it starts
 * (idempotent), scoped to the target class, with terms that state exactly what applies. Stopping the
 * campaign later never deletes it or voids existing enrollments (promises already made are honoured).
 */
export async function ensureCampaignPromotion(tx: Queryable, c: CampaignRow, now: Date): Promise<string | null> {
  const multiplier = c.incentive.type === "bonus_stamps" ? c.incentive.multiplier ?? 0 : 0;
  if (multiplier < 2 || !c.target_class_id) return null;
  if (c.promotion_id) return c.promotion_id;
  const cls = await tx.query<{ ends_at: Date; starts_at: Date; name: string | null }>(
    `select c.starts_at, c.ends_at, ct.name from classes c left join class_types ct on ct.id = c.class_type_id where c.id = $1 and c.organization_id = $2`, [c.target_class_id, c.organization_id]);
  const k = cls.rows[0];
  if (!k) return null;
  const prog = await tx.query<{ max_stamp_multiplier: number }>("select max_stamp_multiplier from loyalty_programs where organization_id = $1 and status = 'active'", [c.organization_id]);
  const effective = Math.min(multiplier, prog.rows[0]?.max_stamp_multiplier ?? multiplier);
  const { rows } = await tx.query<{ id: string }>(
    `insert into promotions (organization_id, name, status, starts_at, ends_at, class_selector, multiplier, min_action, terms, campaign_id, member_eligibility)
     values ($1,$2,'active',$3,$4,$5::jsonb,$6,'reservation_after_start',$7,$8,'{"campaign_recipients": true}'::jsonb) returning id`,
    [c.organization_id, `${effective}x stamps: ${k.name ?? "class"}`, now.toISOString(), k.ends_at.toISOString(), JSON.stringify({ class_ids: [c.target_class_id] }), effective,
      `Book this class after receiving the invitation and attend to earn ${effective}x loyalty stamps for that class. Bonus stamps are awarded after verified attendance, not for booking alone. One bonus per member per class. Cancelled or no-show bookings do not qualify.`, c.id]);
  await tx.query("update campaigns set promotion_id = $2 where id = $1", [c.id, rows[0].id]);
  return rows[0].id;
}

// ---------------------------------------------------------------------------
// Dispatch (the safety-critical path)
// ---------------------------------------------------------------------------

export type DispatchOutcome =
  | { status: "sent"; providerMessageId: string }
  | { status: "suppressed"; reason: string }
  | { status: "deferred"; until: Date }
  | { status: "failed"; error: string; willRetry: boolean }
  | { status: "skipped"; reason: "not_queued" | "campaign_paused" | "not_due" };

const MAX_ATTEMPTS = 3;

/**
 * Sends one queued notification. Every condition is re-verified immediately before the
 * provider call (consent, suppression, frequency, class capacity/notice, link, budget),
 * and the row is claimed with a single conditional UPDATE so concurrent workers can never
 * send the same notification twice. Delivery is AT-MOST-ONCE: a crash after the claim
 * leaves the row in `sending`, which recoverStuckNotifications marks failed (never resends).
 */
export async function dispatchNotification(
  db: Database,
  input: { organizationId: string; notificationId: string; now?: Date; providers?: ProviderSet; appUrl?: string },
): Promise<DispatchOutcome> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const providers = input.providers ?? (await resolveProviders(db, org));

  const pre = await db.query<{ campaign_status: string | null; scheduled_for: Date; status: string }>(
    `select c.status as campaign_status, n.scheduled_for, n.status from notifications n left join campaigns c on c.id = n.campaign_id
      where n.id = $1 and n.organization_id = $2`, [input.notificationId, org]);
  if (!pre.rows[0] || pre.rows[0].status !== "queued") return { status: "skipped", reason: "not_queued" };
  if (pre.rows[0].campaign_status && pre.rows[0].campaign_status !== "running") return { status: "skipped", reason: "campaign_paused" };
  if (pre.rows[0].scheduled_for > now) return { status: "skipped", reason: "not_due" };

  // Atomic claim: exactly one worker wins.
  const claim = await db.query<{ id: string; member_id: string; campaign_id: string | null; channel: Channel; kind: "promotional" | "transactional"; template_key: string; idempotency_key: string; attempts: number; rules_version: number | null }>(
    `update notifications set status = 'sending', attempts = attempts + 1 where id = $1 and organization_id = $2 and status = 'queued'
      returning id, member_id, campaign_id, channel, kind, template_key, idempotency_key, attempts, rules_version`, [input.notificationId, org]);
  const n = claim.rows[0];
  if (!n) return { status: "skipped", reason: "not_queued" };

  const finish = async (status: string, extra: { reason?: string; error?: string; providerId?: string; cost?: number; sentAt?: Date; scheduledFor?: Date } = {}) => {
    await db.query(
      `update notifications set status = $2, suppression_reason = $3, error = $4, provider_message_id = $5, cost_cents = $6, sent_at = $7,
              scheduled_for = coalesce($8, scheduled_for) where id = $1`,
      [n.id, status, extra.reason ?? null, extra.error ?? null, extra.providerId ?? null, extra.cost ?? 0, extra.sentAt?.toISOString() ?? null, extra.scheduledFor?.toISOString() ?? null]);
    await db.query(
      `update campaign_recipients set status = $2 where notification_id = $1 and status not in ('converted')`,
      [n.id, status === "sent" ? "sent" : status === "suppressed" ? "suppressed" : status === "failed" ? "failed" : "queued"]);
  };
  const suppress = async (reason: string): Promise<DispatchOutcome> => { await finish("suppressed", { reason }); return { status: "suppressed", reason }; };

  try {
    const { cfg: msg, branding, tz, promotionalSendingEnabled } = await loadMessagingContext(db, org);
    const [ctx] = await loadMemberContexts(db, { organizationId: org, now, memberIds: [n.member_id] });
    if (!ctx) return suppress("member_not_found");
    const provider = providers[n.channel];

    // Live providers require the environment switch; PROMOTIONAL sends also need the organization's explicit opt-in.
    if (provider.mode === "live" && !(process.env.MESSAGING_ENABLED === "true" && (n.kind === "transactional" || promotionalSendingEnabled))) return suppress("live_sending_disabled");

    const addr = n.channel === "email" ? ctx.email : n.channel === "sms" ? ctx.phone : ctx.memberId;
    const policy = evaluateSendPolicy({
      channel: n.channel, kind: n.kind, hasAddress: Boolean(addr), consent: ctx.consent[n.channel] ?? "unknown",
      suppressed: Boolean(ctx.suppressed[n.channel]),
      // exclude this very notification from its own frequency count
      recentPromotional: await recentPromotionalTimes(db, org, n.member_id, n.id, now), now, tz, cfg: msg,
    });
    if (!policy.allowed) return suppress(policy.reasons[0]);
    if (policy.deferUntil) {
      await finish("queued", { scheduledFor: policy.deferUntil });
      await db.query("update notifications set attempts = attempts - 1 where id = $1", [n.id]);
      return { status: "deferred", until: policy.deferUntil };
    }

    // Campaign context: class capacity is re-read NOW, not trusted from evaluation time.
    const rec = await db.query<{ target_class_id: string | null; id: string }>("select id, target_class_id from campaign_recipients where notification_id = $1", [n.id]);
    const camp = n.campaign_id ? await getCampaign(db, org, n.campaign_id) : null;
    let facts: ClassFacts | null = null;
    const classId = rec.rows[0]?.target_class_id ?? camp?.target_class_id ?? null;
    if (classId) {
      facts = await loadClassFacts(db, org, classId);
      if (!facts) return suppress("class_not_found");
      if (facts.reservedMemberIds.has(n.member_id)) return suppress("already_booked");
      const { cfg: occ } = await loadOccupancyConfig(db, org);
      const stop = classStopReason({ status: facts.status, hoursUntilStart: hoursBetween(now, facts.startsAt), bookable: facts.bookable, confirmed: facts.confirmed },
        stopConfigFor(camp?.objective ?? "quiet_class", occ));
      if (stop) return suppress(stop);
      if (camp?.objective === "last_minute_vacancy") {
        if (facts.canceledMemberIds.has(n.member_id)) return suppress("canceled_this_class");
        if (facts.waitlisted > 0) return suppress("class_has_waitlist");
      }
    }

    // Booking link: only a verified URL on an allowed host. Never an invented deep link.
    const candidates = [facts?.bookingUrl, facts?.scheduleUrl, branding.scheduleUrl];
    const base = candidates.find((u) => isAllowedBookingUrl(u, msg.allowedLinkHosts));
    if (!base) return suppress("no_verified_link");
    const link = withCampaignParams(base, { campaignId: n.campaign_id ?? "none", recipientId: rec.rows[0]?.id });

    // Template (latest active version for this key + channel)
    const tpl = await db.query<{ version: number; subject: string | null; body: string }>(
      "select version, subject, body from notification_templates where organization_id = $1 and key = $2 and channel = $3 and is_active order by version desc limit 1",
      [org, n.template_key, n.channel]);
    const t = tpl.rows[0] ?? DEFAULT_TEMPLATES.filter((d) => d.key === n.template_key && d.channel === n.channel).map((d) => ({ version: 0, subject: d.subject ?? null, body: d.body }))[0];
    if (!t) return suppress("no_template");

    const vars: Partial<Record<TemplateVariable, string>> = {
      first_name: ctx.firstName, business_name: branding.name, booking_link: link,
      studio_name: facts?.locationName, class_name: facts?.className, instructor_name: facts?.instructorName ?? "our instructors",
      class_time: facts ? formatLocal(facts.startsAt, tz, { weekday: undefined, month: undefined, day: undefined, hour: "numeric", minute: "2-digit" }) : undefined,
      class_day: facts ? formatLocal(facts.startsAt, tz, { weekday: "long", month: undefined, day: undefined, hour: undefined, minute: undefined }) : undefined,
      spots_left: facts ? String(Math.max(0, facts.bookable - facts.confirmed)) : undefined,
      bonus_text: `${camp?.incentive.multiplier ?? 2}x loyalty stamps`,
    };
    let body: string;
    let subject: string | undefined;
    try {
      body = renderTemplate(t.body, vars);
      subject = t.subject ? renderTemplate(t.subject, vars) : undefined;
    } catch (e) {
      if (e instanceof TemplateRenderError) return suppress("template_variable_missing");
      throw e;
    }
    const unsubscribeUrl = `${input.appUrl ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"}/u/${signToken({ m: n.member_id, o: org, ch: n.channel }, "unsubscribe", 365 * 86400, now)}`;
    body = appendFooter(n.channel, body, { businessName: branding.name, mailingAddress: msg.business.mailingAddress, supportEmail: branding.supportEmail || msg.business.supportEmail, unsubscribeUrl });

    const cost = await loadCostConfig(db, org);
    const unit = n.channel === "sms" ? cost.smsUnitCostCents : n.channel === "email" ? cost.emailUnitCostCents : 0;
    const res = await provider.send({ channel: n.channel, to: addr as string, subject, body, idempotencyKey: n.idempotency_key, unsubscribeUrl });
    await db.query("update notifications set template_version = $2 where id = $1", [n.id, t.version]);
    await finish("sent", { providerId: res.providerMessageId, cost: unit, sentAt: now });
    if (unit > 0) {
      await db.query(
        `insert into revenue_events (organization_id, member_id, campaign_id, event_type, amount_cents, occurred_at, attribution, source_ref)
         values ($1,$2,$3,'communication_cost',$4,$5,'direct',$6) on conflict (organization_id, event_type, source_ref) do nothing`,
        [org, n.member_id, n.campaign_id, -unit, now.toISOString(), n.id]);
    }
    return { status: "sent", providerMessageId: res.providerMessageId };
  } catch (err) {
    const retryable = err instanceof ProviderError ? err.retryable : false;
    const willRetry = retryable && n.attempts < MAX_ATTEMPTS;
    const message = err instanceof Error ? err.message : "unknown error";
    logger.warn("notification dispatch failed", { notification: n.id, attempts: n.attempts, retryable, error: message });
    if (willRetry) {
      await db.query("update notifications set status = 'queued', error = $2, scheduled_for = $3 where id = $1",
        [n.id, message.slice(0, 300), addHours(now, 0.25 * 2 ** (n.attempts - 1)).toISOString()]);
    } else await finish("failed", { error: message.slice(0, 300) });
    return { status: "failed", error: message, willRetry };
  }
}

async function recentPromotionalTimes(q: Queryable, orgId: string, memberId: string, excludeId: string, now: Date): Promise<Date[]> {
  const { rows } = await q.query<{ t: Date }>(
    `select coalesce(sent_at, scheduled_for) as t from notifications
      where organization_id = $1 and member_id = $2 and kind = 'promotional' and id <> $3 and status in ('sending', 'sent', 'delivered')
        and coalesce(sent_at, scheduled_for) > $4`, [orgId, memberId, excludeId, addDays(now, -7).toISOString()]);
  return rows.map((r) => r.t);
}

/** Worker entry point: moves due scheduled campaigns forward, dispatches due notifications, completes finished campaigns. */
export async function processCampaignQueue(
  db: Database, input: { organizationId: string; now?: Date; limit?: number; providers?: ProviderSet },
): Promise<{ dispatched: Record<string, number>; completedCampaigns: number }> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const due = await db.query<{ id: string }>(
    `select n.id from notifications n join campaigns c on c.id = n.campaign_id
      where n.organization_id = $1 and n.status = 'queued' and n.scheduled_for <= $2 and c.status = 'running'
      order by n.scheduled_for, n.id limit $3`, [org, now.toISOString(), input.limit ?? 200]);
  const dispatched: Record<string, number> = {};
  for (const r of due.rows) {
    const out = await dispatchNotification(db, { organizationId: org, notificationId: r.id, now, providers: input.providers });
    dispatched[out.status] = (dispatched[out.status] ?? 0) + 1;
  }
  const done = await db.query<{ id: string }>(
    `update campaigns set status = 'completed' where organization_id = $1 and status = 'running'
       and not exists (select 1 from notifications n where n.campaign_id = campaigns.id and n.status in ('queued', 'sending'))
       and exists (select 1 from notifications n where n.campaign_id = campaigns.id) returning id`, [org]);
  return { dispatched, completedCampaigns: done.rowCount };
}

/** At-most-once recovery: a `sending` row that never finished is failed, not resent. */
export async function recoverStuckNotifications(db: Database, organizationId: string, now = new Date(), olderThanMinutes = 15): Promise<number> {
  const res = await db.query(
    `update notifications set status = 'failed', error = 'Interrupted while sending. Verify delivery with the provider before retrying.'
      where organization_id = $1 and status = 'sending' and updated_at < $2`, [organizationId, addHours(now, -olderThanMinutes / 60).toISOString()]);
  return res.rowCount;
}

// ---------------------------------------------------------------------------
// Quiet-class evaluation (scheduler job: evaluate_quiet_classes)
// ---------------------------------------------------------------------------

/**
 * Finds upcoming classes below the low-occupancy threshold inside the evaluation window and
 * drafts one campaign per class, awaiting manual approval. Nothing is ever sent from here.
 * Idempotent: a class with a live (non-canceled/failed) quiet-class campaign is skipped.
 */
export async function evaluateQuietClasses(db: Database, input: { organizationId: string; now?: Date }): Promise<{ evaluated: number; drafted: number; campaignIds: string[] }> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const { cfg: occ } = await loadOccupancyConfig(db, org);
  const maxWindow = Math.max(...(occ.evaluateHoursBefore.length ? occ.evaluateHoursBefore : [24]));
  const classes = await upcomingClasses(db, { organizationId: org, now, withinHours: maxWindow });
  const campaignIds: string[] = [];
  let evaluated = 0;
  for (const c of classes) {
    if (c.hoursUntil < occ.minNoticeHours) continue;
    evaluated++;
    if (!isQuiet(c.confirmed, c.bookableCapacity, occ.lowOccupancyThreshold)) continue;
    if (c.remaining < occ.minOpenSpots) continue;
    const existing = await db.query<{ id: string }>(
      "select id from campaigns where organization_id = $1 and objective = 'quiet_class' and target_class_id = $2 and status not in ('canceled', 'failed')", [org, c.classId]);
    if (existing.rows[0]) continue;
    const id = await db.transaction(async (tx) => {
      const cid = await createCampaign(tx, {
        organizationId: org, name: `Quiet class: ${c.className} · ${c.locationName}`, objective: "quiet_class", locationIds: [c.locationId],
        channels: ["email", "sms"], targetClassId: c.classId, templateKey: "quiet_class", status: "pending_approval",
        incentive: { type: "bonus_stamps", multiplier: occ.bonusMultiplier, expected_conversion_rate: 0.1 },
        triggerRule: { kind: "below_occupancy", threshold: occ.lowOccupancyThreshold, evaluated_hours_before: Math.round(c.hoursUntil) },
      });
      await audit(tx, { organizationId: org, actor: SYSTEM, action: "campaign.auto_drafted", entityType: "campaign", entityId: cid, metadata: { class_id: c.classId, fill_pct: Math.round(c.fillPct * 100) } });
      return cid;
    });
    campaignIds.push(id);
  }
  return { evaluated, drafted: campaignIds.length, campaignIds };
}


// ---------------------------------------------------------------------------
// Automatic win-back (scheduler job: evaluate_win_back)
// ---------------------------------------------------------------------------

/** Who counts as lapsed for the automatic draft: a regular who has missed a week to two weeks (the window where one nudge works best). */
export const AUTO_WIN_BACK_PRESET = "days_7_14" as const;

/**
 * Once a day, drafts ONE win-back campaign for members who have just drifted away (7 to 14 days without a class), each paired with an
 * open class that matches their own studio, weekday, hour and instructor. The draft waits for a person to approve it: nothing is sent from here.
 *  - Idempotent per studio-local day (a second run the same day creates nothing).
 *  - A draft nobody approved is superseded (canceled) by the next day's, so stale lists are never sent.
 *  - If no member is eligible, nothing is left behind (no empty drafts).
 */
export async function evaluateWinBack(
  db: Database, input: { organizationId: string; now?: Date },
): Promise<{ evaluated: number; drafted: number; superseded: number; campaignIds: string[] }> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const { tz } = await loadMessagingContext(db, org);
  const dayStart = startOfLocalDay(now, tz);
  const none = { evaluated: 0, drafted: 0, superseded: 0, campaignIds: [] as string[] };

  const today = await db.query<{ id: string }>(
    `select id from campaigns where organization_id = $1 and objective = 'win_back' and created_by is null
        and trigger_rule->>'auto_preset' = $2 and trigger_rule->>'auto_day' = $3 and status not in ('canceled', 'failed')`,
    [org, AUTO_WIN_BACK_PRESET, dayStart.toISOString()]); // keyed by the injected clock's studio-local day, not by the database clock
  if (today.rows[0]) return none;

  const preset = WIN_BACK_PRESETS[AUTO_WIN_BACK_PRESET];
  const id = await db.transaction(async (tx) => {
    const stale = await tx.query<{ id: string }>(
      `select id from campaigns where organization_id = $1 and objective = 'win_back' and created_by is null
          and trigger_rule->>'auto_preset' = $2 and status = 'pending_approval' for update`, [org, AUTO_WIN_BACK_PRESET]);
    for (const s of stale.rows)
      await transitionCampaign(tx, { organizationId: org, campaignId: s.id, to: "canceled", actor: SYSTEM, reason: "Superseded by a newer automatic win-back draft" });
    none.superseded = stale.rows.length;
    return createCampaign(tx, {
      organizationId: org, name: `Win-back · ${formatLocal(now, tz, { weekday: undefined, hour: undefined, minute: undefined })}`, objective: "win_back", locationIds: [],
      channels: ["email", "sms"], templateKey: "win_back", status: "pending_approval",
      triggerRule: { ...preset.rule, auto_preset: AUTO_WIN_BACK_PRESET, auto_day: dayStart.toISOString() },
    });
  });

  const preview = await buildCampaignRecipients(db, { organizationId: org, campaignId: id, now });
  const reachable = preview.eligible + preview.holdout;
  const evaluated = reachable + preview.excluded;
  if (reachable === 0) {
    await db.query("delete from campaigns where id = $1 and organization_id = $2 and status = 'pending_approval'", [id, org]);
    return { ...none, evaluated };
  }
  await audit(db, {
    organizationId: org, actor: SYSTEM, action: "campaign.auto_drafted", entityType: "campaign", entityId: id,
    metadata: { objective: "win_back", preset: AUTO_WIN_BACK_PRESET, eligible: preview.eligible, holdout: preview.holdout, excluded: preview.excluded },
  });
  return { evaluated, drafted: 1, superseded: none.superseded, campaignIds: [id] };
}

// ---------------------------------------------------------------------------
// Freed spots (scheduler job: evaluate_freed_spots)
// ---------------------------------------------------------------------------

/**
 * A member cancels late online, or calls in and the front desk cancels for them. Nobody is penalised by this engine:
 * the spot is offered to members who might fill it, for bonus stamps. (Whether the cancellation costs a fee or a credit
 * is decided in the booking system, which this product never writes to.)
 *
 * For each class that has not started and has a short-notice cancellation, this drafts ONE freed-spot campaign:
 *  - short notice = the booking system flagged it `late_canceled`, or the cancellation time is within `maxHoursBeforeStart` of the start;
 *  - skipped when the class is full again, has a waitlist (waitlisted members get the spot first), or is too close to the start;
 *  - the people who canceled this class are never invited into it (no cancel-and-rebook for a bonus);
 *  - recipients are ranked by fit (studio, weekday, hour, instructor) and re-checked at send time like every campaign;
 *  - the draft waits for approval unless an administrator switched on `freedSpot.autoSend`; with it on, the system approves
 *    and queues the offer, and every consent, quiet-hours, frequency, budget and live-sending check still applies;
 *  - if nobody is eligible the draft is canceled with the reason recorded, and the same cancellation is never evaluated again.
 * Idempotent: a class with a live freed-spot campaign, or a cancellation already evaluated, is skipped.
 */
export async function evaluateFreedSpots(
  db: Database, input: { organizationId: string; now?: Date },
): Promise<{ evaluated: number; drafted: number; autoSent: number; campaignIds: string[] }> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const out = { evaluated: 0, drafted: 0, autoSent: 0, campaignIds: [] as string[] };
  const { cfg: occ } = await loadOccupancyConfig(db, org);
  const f = occ.freedSpot;
  if (!f.enabled) return out;
  const classCfg = stopConfigFor("last_minute_vacancy", occ);

  const cands = await db.query<{ class_id: string; reservation_id: string }>(
    `select distinct on (c.id) c.id as class_id, r.id as reservation_id
       from reservations r join classes c on c.id = r.class_id
      where r.organization_id = $1 and c.organization_id = $1
        and r.status in ('canceled', 'late_canceled') and c.status = 'scheduled'
        and c.starts_at > $2 and c.starts_at <= $3
        and (r.status = 'late_canceled' or (r.canceled_at is not null and c.starts_at - r.canceled_at <= $4::float * interval '1 hour'))
      order by c.id, coalesce(r.canceled_at, r.updated_at) desc`,
    [org, now.toISOString(), addHours(now, f.maxHoursBeforeStart).toISOString(), f.maxHoursBeforeStart]);

  for (const cand of cands.rows) {
    const done = await db.query(
      `select 1 from campaigns where organization_id = $1 and objective = 'last_minute_vacancy' and target_class_id = $2
          and (status not in ('canceled', 'failed') or trigger_rule->>'canceled_reservation_id' = $3) limit 1`, [org, cand.class_id, cand.reservation_id]);
    if (done.rowCount > 0) continue;

    const facts = await loadClassFacts(db, org, cand.class_id);
    if (!facts) continue;
    out.evaluated++;
    const hoursUntil = hoursBetween(now, facts.startsAt);
    if (classStopReason({ status: facts.status, hoursUntilStart: hoursUntil, bookable: facts.bookable, confirmed: facts.confirmed }, classCfg)) continue;
    if (facts.waitlisted > 0) continue;

    const id = await db.transaction((tx) => createCampaign(tx, {
      organizationId: org, name: `Spot opened: ${facts.className} · ${facts.locationName}`, objective: "last_minute_vacancy",
      locationIds: [facts.locationId], channels: ["sms", "email"], targetClassId: facts.classId, templateKey: "last_minute_vacancy", status: "pending_approval",
      holdoutPct: 0, // one spot, a handful of invitees: a holdout group could not measure anything and would only withhold the offer
      incentive: { type: "bonus_stamps", multiplier: f.bonusMultiplier, expected_conversion_rate: 0.15 },
      triggerRule: { kind: "spot_freed", canceled_reservation_id: cand.reservation_id, hours_before_start: Math.round(hoursUntil * 10) / 10 },
    }));

    let reachable = 0;
    let why: string | null = null;
    try {
      const preview = await buildCampaignRecipients(db, { organizationId: org, campaignId: id, now });
      reachable = preview.eligible + preview.holdout;
      if (reachable === 0) why = "No member is eligible to be offered this spot";
    } catch (e) {
      if (!(e instanceof CampaignError)) throw e;
      why = e.message;
    }
    if (why) {
      await db.transaction((tx) => transitionCampaign(tx, { organizationId: org, campaignId: id, to: "canceled", actor: SYSTEM, reason: why! }));
      continue;
    }

    await audit(db, { organizationId: org, actor: SYSTEM, action: "campaign.auto_drafted", entityType: "campaign", entityId: id,
      metadata: { objective: "last_minute_vacancy", class_id: facts.classId, reservation_id: cand.reservation_id, hours_before_start: Math.round(hoursUntil * 10) / 10, eligible: reachable } });
    out.drafted++;
    out.campaignIds.push(id);

    if (f.autoSend) {
      try {
        await db.transaction((tx) => transitionCampaign(tx, { organizationId: org, campaignId: id, to: "approved", actor: SYSTEM }));
        await audit(db, { organizationId: org, actor: SYSTEM, action: "campaign.auto_approved", entityType: "campaign", entityId: id, metadata: { reason: "freed_spot_auto_send_enabled" } });
        await queueCampaign(db, { organizationId: org, campaignId: id, actor: SYSTEM, now });
        out.autoSent++;
      } catch (e) {
        if (!(e instanceof CampaignError)) throw e;
        // e.g. the monthly budget would be exceeded: the offer stays approved but unsent for an administrator to decide.
        await audit(db, { organizationId: org, actor: SYSTEM, action: "campaign.auto_send_blocked", entityType: "campaign", entityId: id, metadata: { code: e.code } });
      }
    }
  }
  return out;
}
