import type { Queryable } from "@/lib/database/types";
import { formatLocal } from "@/lib/time";
import { DEFAULT_TEMPLATES } from "@/modules/notifications/templates";
import type { Channel } from "@/modules/notifications/policy";
import { renderPreview, type TemplatePreview } from "@/modules/settings/templates";
import { loadClassFacts, type ClassFacts } from "./context";
import type { CampaignRow, CampaignStatus } from "./service";
import { WIN_BACK_PRESETS } from "./schemas";

/** Read models for the campaign screens. All take a Queryable so the caller chooses the actor (RLS applies for staff). */

export interface RecipientCounts {
  /** Selected for messaging: eligible + everything that came after (queued, sent, failed, suppressed, converted). */
  eligible: number;
  holdout: number;
  excluded: number;
}
export interface MessageCounts {
  queued: number;
  sent: number;
  suppressed: number;
  failed: number;
}

export interface CampaignListRow {
  id: string;
  name: string;
  objective: CampaignRow["objective"];
  status: CampaignStatus;
  channels: string[];
  locationIds: string[];
  holdoutPct: number;
  scheduledAt: Date | null;
  createdAt: Date;
  /** Created by the scheduler (evaluate_quiet_classes), not by a person. */
  autoDrafted: boolean;
  recipients: RecipientCounts;
  messages: MessageCounts;
  estimatedDeliveryCostCents: number;
  estimatedRewardCostCents: number;
}

export interface CampaignFilters {
  status?: CampaignStatus;
  objective?: string;
  /** Studio restriction for studio managers (undefined = all). */
  locationScope?: string[];
}

const LIST_SQL = `
  select c.id, c.name, c.objective, c.status, c.channels, c.location_ids, c.holdout_pct, c.scheduled_at, c.created_at, (c.created_by is null) as auto_drafted,
         c.estimated_delivery_cost_cents, c.estimated_reward_cost_cents,
         rc.eligible, rc.holdout, rc.excluded, nm.queued, nm.sent, nm.suppressed, nm.failed
    from campaigns c
    left join lateral (
      select count(*) filter (where status in ('eligible', 'queued', 'sent', 'converted', 'failed', 'suppressed'))::int as eligible,
             count(*) filter (where status = 'holdout')::int as holdout,
             count(*) filter (where status = 'excluded')::int as excluded
        from campaign_recipients r where r.campaign_id = c.id and r.organization_id = c.organization_id) rc on true
    left join lateral (
      select count(*) filter (where status = 'queued')::int as queued,
             count(*) filter (where status in ('sent', 'delivered'))::int as sent,
             count(*) filter (where status = 'suppressed')::int as suppressed,
             count(*) filter (where status = 'failed')::int as failed
        from notifications n where n.campaign_id = c.id and n.organization_id = c.organization_id) nm on true`;

interface ListDbRow {
  id: string; name: string; objective: CampaignRow["objective"]; status: CampaignStatus; channels: string[]; location_ids: string[]; holdout_pct: number;
  scheduled_at: Date | null; created_at: Date; auto_drafted: boolean; estimated_delivery_cost_cents: number; estimated_reward_cost_cents: number;
  eligible: number; holdout: number; excluded: number; queued: number; sent: number; suppressed: number; failed: number;
}

const mapList = (r: ListDbRow): CampaignListRow => ({
  id: r.id, name: r.name, objective: r.objective, status: r.status, channels: r.channels, locationIds: r.location_ids, holdoutPct: r.holdout_pct,
  scheduledAt: r.scheduled_at, createdAt: r.created_at, autoDrafted: r.auto_drafted,
  recipients: { eligible: r.eligible, holdout: r.holdout, excluded: r.excluded },
  messages: { queued: r.queued, sent: r.sent, suppressed: r.suppressed, failed: r.failed },
  estimatedDeliveryCostCents: r.estimated_delivery_cost_cents, estimatedRewardCostCents: r.estimated_reward_cost_cents,
});

export async function listCampaigns(q: Queryable, orgId: string, f: CampaignFilters = {}, limit = 100): Promise<CampaignListRow[]> {
  const { rows } = await q.query<ListDbRow>(
    `${LIST_SQL}
      where c.organization_id = $1 and ($2::text is null or c.status = $2) and ($3::text is null or c.objective = $3)
        and ($4::uuid[] is null or (cardinality(c.location_ids) > 0 and c.location_ids <@ $4::uuid[]))
      order by c.created_at desc limit $5`,
    [orgId, f.status ?? null, f.objective ?? null, f.locationScope?.length ? f.locationScope : null, limit]);
  return rows.map(mapList);
}

export interface AutoDraft extends CampaignListRow {
  classId: string | null;
  className: string | null;
  locationName: string | null;
  startsAt: Date | null;
  evaluatedHoursBefore: number | null;
}

/** Quiet-class campaigns drafted by the scheduler that are waiting for a human decision. Nothing is sent from them. */
export async function listAutoDrafts(q: Queryable, orgId: string, locationScope?: string[]): Promise<AutoDraft[]> {
  const { rows } = await q.query<ListDbRow & { class_id: string | null; class_name: string | null; location_name: string | null; starts_at: Date | null; eval_hours: number | null }>(
    `select x.*, cl.id as class_id, ct.name as class_name, l.name as location_name, cl.starts_at, (x.trigger_rule->>'evaluated_hours_before')::int as eval_hours
       from (${LIST_SQL.replace("select c.id,", "select c.trigger_rule, c.target_class_id, c.id,")}
              where c.organization_id = $1 and c.status = 'pending_approval' and c.created_by is null
                and ($2::uuid[] is null or (cardinality(c.location_ids) > 0 and c.location_ids <@ $2::uuid[]))) x
       left join classes cl on cl.id = x.target_class_id and cl.organization_id = $1
       left join class_types ct on ct.id = cl.class_type_id
       left join locations l on l.id = cl.location_id
      order by cl.starts_at nulls last, x.created_at`,
    [orgId, locationScope?.length ? locationScope : null]);
  return rows.map((r) => ({ ...mapList(r), classId: r.class_id, className: r.class_name, locationName: r.location_name, startsAt: r.starts_at, evaluatedHoursBefore: r.eval_hours }));
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export interface CampaignFull extends CampaignRow {
  approved_by: string | null;
  approved_at: Date | null;
  stopped_reason: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CampaignDetail {
  campaign: CampaignFull;
  creatorName: string | null;
  approverName: string | null;
  autoDrafted: boolean;
  targetClass: ClassFacts | null;
  rulesHistory: { version: number; createdAt: Date; rules: Record<string, unknown> }[];
  recipients: RecipientCounts & { queued: number; evaluatedAt: Date | null };
  exclusionReasons: { reason: string; n: number }[];
  messages: MessageCounts & { delivered: number };
  suppressionReasons: { reason: string; n: number }[];
  promotion: { id: string; status: string; multiplier: number } | null;
}

export async function loadCampaignDetail(q: Queryable, orgId: string, id: string): Promise<CampaignDetail | null> {
  const c = await q.query<CampaignFull>("select * from campaigns where id = $1 and organization_id = $2", [id, orgId]);
  const campaign = c.rows[0];
  if (!campaign) return null;
  const names = await q.query<{ id: string; full_name: string }>("select id, full_name from staff_users where id = any($1::uuid[])", [[campaign.created_by, campaign.approved_by].filter(Boolean)]);
  const nameOf = (u: string | null) => names.rows.find((n) => n.id === u)?.full_name ?? null;
  const rules = await q.query<{ version: number; created_at: Date; rules: Record<string, unknown> }>(
    "select version, created_at, rules from campaign_rules where campaign_id = $1 and organization_id = $2 order by version desc", [id, orgId]);
  const rc = await q.query<{ eligible: number; holdout: number; excluded: number; queued: number; evaluated_at: Date | null }>(
    `select count(*) filter (where status in ('eligible', 'queued', 'sent', 'converted', 'failed', 'suppressed'))::int eligible,
            count(*) filter (where status = 'holdout')::int holdout, count(*) filter (where status = 'excluded')::int excluded,
            count(*) filter (where status = 'queued')::int queued, max(evaluated_at) evaluated_at
       from campaign_recipients where campaign_id = $1 and organization_id = $2`, [id, orgId]);
  const ex = await q.query<{ reason: string; n: number }>(
    "select exclusion_reason as reason, count(*)::int n from campaign_recipients where campaign_id = $1 and organization_id = $2 and status = 'excluded' and exclusion_reason is not null group by 1 order by 2 desc",
    [id, orgId]);
  const mc = await q.query<{ queued: number; sent: number; delivered: number; suppressed: number; failed: number }>(
    `select count(*) filter (where status = 'queued')::int queued, count(*) filter (where status in ('sent', 'delivered'))::int sent,
            count(*) filter (where status = 'delivered')::int delivered, count(*) filter (where status = 'suppressed')::int suppressed,
            count(*) filter (where status = 'failed')::int failed
       from notifications where campaign_id = $1 and organization_id = $2`, [id, orgId]);
  const sr = await q.query<{ reason: string; n: number }>(
    "select suppression_reason as reason, count(*)::int n from notifications where campaign_id = $1 and organization_id = $2 and status = 'suppressed' and suppression_reason is not null group by 1 order by 2 desc",
    [id, orgId]);
  const promo = campaign.promotion_id
    ? (await q.query<{ id: string; status: string; multiplier: number }>("select id, status, multiplier from promotions where id = $1 and organization_id = $2", [campaign.promotion_id, orgId])).rows[0] ?? null
    : null;
  return {
    campaign, creatorName: nameOf(campaign.created_by), approverName: nameOf(campaign.approved_by), autoDrafted: campaign.created_by === null,
    targetClass: campaign.target_class_id ? await loadClassFacts(q, orgId, campaign.target_class_id) : null,
    rulesHistory: rules.rows.map((r) => ({ version: r.version, createdAt: r.created_at, rules: r.rules })),
    recipients: { eligible: rc.rows[0].eligible, holdout: rc.rows[0].holdout, excluded: rc.rows[0].excluded, queued: rc.rows[0].queued, evaluatedAt: rc.rows[0].evaluated_at },
    exclusionReasons: ex.rows, messages: mc.rows[0], suppressionReasons: sr.rows, promotion: promo,
  };
}

export type RecipientFilter = "all" | "eligible" | "holdout" | "excluded";

export interface RecipientRow {
  id: string;
  memberId: string;
  /** First name + last initial when the viewer may see members; otherwise a short opaque id. */
  displayName: string;
  status: string;
  exclusionReason: string | null;
  channel: string | null;
  signals: string[];
  relevance: number | null;
  daysSinceLast: number | null;
  risk: string | null;
  matchScore: number | null;
  /** Freed-spot offers: 1 = invited first; later waves are invited only if the spot is still open. */
  wave: number | null;
  suggestedClass: { id: string; label: string } | null;
}

export async function loadRecipients(
  q: Queryable, orgId: string, campaignId: string, opts: { filter: RecipientFilter; limit?: number; showNames: boolean; tz: string },
): Promise<{ rows: RecipientRow[]; total: number }> {
  const where = {
    all: "true", eligible: "cr.status in ('eligible', 'queued', 'sent', 'converted', 'failed', 'suppressed')", holdout: "cr.status = 'holdout'", excluded: "cr.status = 'excluded'",
  }[opts.filter];
  const total = await q.query<{ n: number }>(`select count(*)::int n from campaign_recipients cr where cr.campaign_id = $1 and cr.organization_id = $2 and ${where}`, [campaignId, orgId]);
  const { rows } = await q.query<{
    id: string; member_id: string; first_name: string; last_name: string; status: string; exclusion_reason: string | null; explanation: Record<string, unknown>;
    class_id: string | null; class_name: string | null; location_name: string | null; starts_at: Date | null;
  }>(
    `select cr.id, cr.member_id, m.first_name, m.last_name, cr.status, cr.exclusion_reason, cr.explanation,
            cl.id as class_id, ct.name as class_name, l.name as location_name, cl.starts_at
       from campaign_recipients cr join members m on m.id = cr.member_id and m.organization_id = cr.organization_id
       left join classes cl on cl.id = cr.target_class_id and cl.organization_id = cr.organization_id
       left join class_types ct on ct.id = cl.class_type_id left join locations l on l.id = cl.location_id
      where cr.campaign_id = $1 and cr.organization_id = $2 and ${where}
      order by coalesce((cr.explanation->>'relevance')::int, (cr.explanation->>'match_score')::int, 0) desc, cr.member_id limit $3`,
    [campaignId, orgId, opts.limit ?? 100]);
  return {
    total: total.rows[0].n,
    rows: rows.map((r) => {
      const e = r.explanation ?? {};
      const num = (k: string) => (typeof e[k] === "number" ? (e[k] as number) : null);
      return {
        id: r.id, memberId: r.member_id,
        displayName: opts.showNames ? `${r.first_name} ${r.last_name.slice(0, 1)}.` : `Member ····${r.member_id.slice(-4)}`,
        status: r.status, exclusionReason: r.exclusion_reason, channel: typeof e.channel === "string" ? e.channel : null,
        signals: Array.isArray(e.signals) ? (e.signals as unknown[]).filter((s): s is string => typeof s === "string") : [],
        relevance: num("relevance"), daysSinceLast: num("days_since_last"), risk: typeof e.risk === "string" ? e.risk : null, matchScore: num("match_score"), wave: num("wave"),
        suggestedClass: r.class_id ? { id: r.class_id, label: `${r.class_name ?? "Class"} · ${r.location_name ?? ""} · ${r.starts_at ? formatLocal(r.starts_at, opts.tz) : ""}`.replace(/ · $/, "") } : null,
      };
    }),
  };
}

export interface MessageRow {
  id: string; displayName: string; channel: string; status: string; provider: string; suppressionReason: string | null; error: string | null;
  scheduledFor: Date; sentAt: Date | null; costCents: number; attempts: number;
}

export async function loadMessages(q: Queryable, orgId: string, campaignId: string, opts: { showNames: boolean; limit?: number }): Promise<{ rows: MessageRow[]; total: number }> {
  const total = await q.query<{ n: number }>("select count(*)::int n from notifications where campaign_id = $1 and organization_id = $2", [campaignId, orgId]);
  const { rows } = await q.query<{
    id: string; member_id: string | null; first_name: string | null; last_name: string | null; channel: string; status: string; provider: string;
    suppression_reason: string | null; error: string | null; scheduled_for: Date; sent_at: Date | null; cost_cents: number; attempts: number;
  }>(
    `select n.id, n.member_id, m.first_name, m.last_name, n.channel, n.status, n.provider, n.suppression_reason, n.error, n.scheduled_for, n.sent_at, n.cost_cents, n.attempts
       from notifications n left join members m on m.id = n.member_id and m.organization_id = n.organization_id
      where n.campaign_id = $1 and n.organization_id = $2 order by n.scheduled_for, n.id limit $3`, [campaignId, orgId, opts.limit ?? 100]);
  return {
    total: total.rows[0].n,
    rows: rows.map((r) => ({
      id: r.id, channel: r.channel, status: r.status, provider: r.provider, suppressionReason: r.suppression_reason, error: r.error, scheduledFor: r.scheduled_for, sentAt: r.sent_at,
      costCents: r.cost_cents, attempts: r.attempts,
      displayName: !r.member_id ? "Removed member" : opts.showNames && r.first_name ? `${r.first_name} ${(r.last_name ?? "").slice(0, 1)}.` : `Member ····${r.member_id.slice(-4)}`,
    })),
  };
}

// ---------------------------------------------------------------------------
// Template preview, estimate note and class options
// ---------------------------------------------------------------------------

export interface ChannelPreview { channel: Channel; templateVersion: number | null; builtin: boolean; preview: TemplatePreview; missing: boolean }

/**
 * Renders the template each channel WOULD use. Member-specific values (first name, link) are SAMPLE
 * values; class details come from the target class when there is one.
 */
export async function loadTemplatePreviews(
  q: Queryable, orgId: string, c: CampaignRow, facts: ClassFacts | null, footer: { businessName: string; mailingAddress: string; supportEmail: string }, tz: string,
): Promise<ChannelPreview[]> {
  const key = c.template_key ?? c.objective;
  const overrides = facts ? {
    class_name: facts.className, studio_name: facts.locationName, instructor_name: facts.instructorName ?? "our instructors",
    class_time: formatLocal(facts.startsAt, tz, { weekday: undefined, month: undefined, day: undefined, hour: "numeric", minute: "2-digit" }),
    class_day: formatLocal(facts.startsAt, tz, { weekday: "long", month: undefined, day: undefined, hour: undefined, minute: undefined }),
    spots_left: String(Math.max(0, facts.bookable - facts.confirmed)),
  } : {};
  const out: ChannelPreview[] = [];
  for (const channel of c.channels) {
    const t = await q.query<{ version: number; subject: string | null; body: string }>(
      "select version, subject, body from notification_templates where organization_id = $1 and key = $2 and channel = $3 and is_active order by version desc limit 1", [orgId, key, channel]);
    const dflt = DEFAULT_TEMPLATES.find((d) => d.key === key && d.channel === channel);
    const tpl = t.rows[0] ?? (dflt ? { version: 0, subject: dflt.subject ?? null, body: dflt.body } : null);
    if (!tpl) { out.push({ channel, templateVersion: null, builtin: false, missing: true, preview: { ok: false, problems: ["No template exists for this channel. Messages would be suppressed (no_template)."] } }); continue; }
    out.push({
      channel, templateVersion: t.rows[0] ? tpl.version : null, builtin: !t.rows[0], missing: false,
      preview: renderPreview(channel, tpl, footer, { ...overrides, bonus_text: `${c.incentive.multiplier ?? 2}x loyalty stamps` }),
    });
  }
  return out;
}

/** Average reward cost per stamp, using the same formula as the engine's estimate (read-only). */
export async function rewardCostPerStamp(q: Queryable, orgId: string): Promise<number> {
  const { rows } = await q.query<{ cycle: number; total: number }>(
    `select p.cycle_length as cycle, coalesce(sum(r.fulfillment_cost_cents) filter (where r.is_active), 0)::int as total
       from loyalty_programs p left join reward_rules r on r.program_id = p.id
      where p.organization_id = $1 and p.status = 'active' group by p.cycle_length`, [orgId]);
  return rows[0] ? rows[0].total / rows[0].cycle : 0;
}

/** Plain explanation of what the stored cost estimates assume. Always an ESTIMATE, never a forecast. */
export function describeEstimate(c: CampaignRow, eligible: number, perStampCents: number): string {
  const mult = c.incentive.multiplier ?? 1;
  const rate = c.incentive.expected_conversion_rate;
  const delivery = `Delivery = ${eligible} eligible recipient(s) × the per-message cost set in Settings → Costs.`;
  if (mult < 2) return `ESTIMATE, not a forecast. ${delivery} This campaign offers no bonus stamps, so the reward-cost estimate is $0.`;
  const assumed = typeof rate === "number" ? `${Math.round(rate * 100)}% of eligible recipients attend` : "an assumed share of eligible recipients attend (not recorded on this campaign)";
  return `ESTIMATE, not a forecast. ${delivery} Reward = assumes ${assumed} and earn ${mult - 1} bonus stamp(s) each, valued at the configured average reward cost per stamp (${Math.round(perStampCents)}¢). Refreshing the recipient list recalculates it.`;
}

export interface ClassOption { id: string; label: string; locationId: string; startsAt: Date; fillPct: number; remaining: number }

export function triggerLabel(rule: Record<string, unknown>): string {
  // jsonb does not preserve key order, so compare the meaningful fields rather than the serialised text.
  const same = (a: Record<string, unknown>, b: Record<string, unknown>) => a.kind === b.kind && (a.days ?? null) === (b.days ?? null) && (a.maxDays ?? null) === (b.maxDays ?? null);
  const hit = Object.values(WIN_BACK_PRESETS).find((p) => same(p.rule, rule));
  if (hit) return hit.label;
  if (rule.kind === "below_occupancy") return `Class below ${Math.round(Number(rule.threshold ?? 0) * 100)}% reserved occupancy${rule.evaluated_hours_before ? ` (evaluated about ${rule.evaluated_hours_before} h before the class)` : ""}`;
  if (rule.kind === "manual_class_selection") return "Class chosen manually by staff";
  return typeof rule.kind === "string" ? rule.kind.replace(/_/g, " ") : "Not recorded";
}
