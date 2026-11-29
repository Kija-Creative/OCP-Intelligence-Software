import type { Database } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { hasPermission, type Permission, type Role } from "@/lib/auth/permissions";
import { zonedToUtc, addHours, formatLocal } from "@/lib/time";
import { DEFAULT_TEMPLATES } from "@/modules/notifications/templates";
import type { ProviderSet } from "@/modules/notifications/providers";
import { loadOccupancyConfig } from "@/modules/occupancy/service";
import { loadClassFacts, loadMessagingContext } from "./context";
import {
  buildCampaignRecipients, CampaignError, createCampaign, getCampaign, processCampaignQueue, queueCampaign, transitionCampaign,
  type CampaignRow, type CampaignStatus, type RecipientPreview,
} from "./service";
import { newCampaignSchema, WIN_BACK_PRESETS } from "./schemas";

/**
 * Staff commands for the campaign UI. Each one: checks the role's permission, scopes every
 * lookup to the caller's organization (and studios, for studio managers), validates input, then
 * calls the existing engine. The engine keeps enforcing consent, capacity re-checks, budgets and
 * idempotency: nothing here bypasses it, and nothing here sends a message directly.
 */

export class CommandError extends CampaignError {
  constructor(code: string, message: string, public issues: Record<string, string> = {}) {
    super(code, message);
  }
}

export interface StaffPrincipal {
  orgId: string;
  userId: string;
  role: Role;
  /** Studios a studio manager is limited to. Empty / undefined = all studios. */
  locationIds?: string[];
}

const actorOf = (p: StaffPrincipal): Actor => ({ kind: "staff", userId: p.userId });

function need(p: StaffPrincipal, permission: Permission): void {
  if (!hasPermission(p.role, permission)) throw new CommandError("forbidden", `Your role is not permitted to do this (${permission} required).`);
}

const scoped = (p: StaffPrincipal) => (p.locationIds && p.locationIds.length > 0 ? p.locationIds : null);

/**
 * A studio-restricted manager may only see/manage campaigns that are entirely inside their studios.
 * An all-studio campaign (no location list) needs unrestricted access.
 */
export function campaignInScope(p: Pick<StaffPrincipal, "locationIds">, c: { location_ids: string[] }): boolean {
  const s = scoped(p as StaffPrincipal);
  if (!s) return true;
  return c.location_ids.length > 0 && c.location_ids.every((id) => s.includes(id));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadOwned(db: Database, p: StaffPrincipal, id: string): Promise<CampaignRow> {
  if (!UUID.test(id)) throw new CommandError("not_found", "Campaign not found");
  const c = await getCampaign(db, p.orgId, id); // explicit organization filter
  if (!c || !campaignInScope(p, c)) throw new CommandError("not_found", "Campaign not found");
  return c;
}

/** Parses a wall-clock "YYYY-MM-DDTHH:mm" in the organization's timezone into a UTC instant. */
export function parseLocalDateTime(v: string, tz: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v);
  if (!m) throw new CommandError("invalid_input", "Use a valid date and time");
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const out = zonedToUtc(y, mo, d, h, mi, tz);
  if (Number.isNaN(out.getTime())) throw new CommandError("invalid_input", "Use a valid date and time");
  return out;
}

const eligibleCount = async (db: Database, p: StaffPrincipal, campaignId: string) =>
  (await db.query<{ n: number }>("select count(*)::int n from campaign_recipients where campaign_id = $1 and organization_id = $2 and status = 'eligible'", [campaignId, p.orgId])).rows[0].n;

async function templateAvailable(db: Database, orgId: string, key: string, channel: string): Promise<boolean> {
  const { rows } = await db.query("select 1 from notification_templates where organization_id = $1 and key = $2 and channel = $3 and is_active limit 1", [orgId, key, channel]);
  return rows.length > 0 || DEFAULT_TEMPLATES.some((d) => d.key === key && d.channel === channel);
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function createCampaignCommand(db: Database, p: StaffPrincipal, raw: unknown, now = new Date()): Promise<{ id: string }> {
  need(p, "campaigns.manage");
  const parsed = newCampaignSchema.safeParse(raw);
  if (!parsed.success) {
    const issues: Record<string, string> = {};
    for (const i of parsed.error.issues) if (!(i.path.join(".") in issues)) issues[i.path.join(".") || "_"] = i.message;
    throw new CommandError("invalid_input", parsed.error.issues[0]?.message ?? "Invalid campaign", issues);
  }
  const v = parsed.data;
  const { tz } = await loadMessagingContext(db, p.orgId);
  const limit = scoped(p);

  let locationIds: string[] = [];
  let targetClassId: string | null = null;
  let startsAt: Date | null = null;
  let incentive: CampaignRow["incentive"] = {};
  let triggerRule: Record<string, unknown> = {};

  if (v.objective === "quiet_class") {
    const facts = await loadClassFacts(db, p.orgId, v.targetClassId!); // filters by organization
    if (!facts) throw new CommandError("not_found", "That class does not exist in this organization", { targetClassId: "Choose one of the listed classes" });
    if (limit && !limit.includes(facts.locationId)) throw new CommandError("out_of_scope", "That class is at a studio you do not manage", { targetClassId: "Choose a class at your own studio" });
    if (facts.status !== "scheduled" || facts.startsAt <= now) throw new CommandError("invalid_input", "That class is not an upcoming scheduled class", { targetClassId: "Choose an upcoming class" });
    const dup = await db.query<{ name: string }>(
      "select name from campaigns where organization_id = $1 and objective = 'quiet_class' and target_class_id = $2 and status not in ('canceled', 'failed') limit 1", [p.orgId, facts.classId]);
    if (dup.rows[0]) throw new CommandError("duplicate", `This class already has a live campaign (“${dup.rows[0].name}”). Cancel it first, or use it.`, { targetClassId: "A campaign already exists for this class" });
    const prog = await db.query<{ max_stamp_multiplier: number }>("select max_stamp_multiplier from loyalty_programs where organization_id = $1 and status = 'active'", [p.orgId]);
    if (!prog.rows[0]) throw new CommandError("no_program", "There is no active loyalty program, so a stamp bonus cannot be offered.");
    if (v.bonusMultiplier! > prog.rows[0].max_stamp_multiplier)
      throw new CommandError("invalid_input", `The loyalty program caps stamp multipliers at ${prog.rows[0].max_stamp_multiplier}x, so a ${v.bonusMultiplier}x promise could not be honoured.`, { bonusMultiplier: `At most ${prog.rows[0].max_stamp_multiplier}` });
    locationIds = [facts.locationId];
    targetClassId = facts.classId;
    startsAt = facts.startsAt;
    incentive = { type: "bonus_stamps", multiplier: v.bonusMultiplier, expected_conversion_rate: v.assumedAttendancePct! / 100 };
    triggerRule = { kind: "manual_class_selection" };
  } else {
    const wanted = [...new Set(v.locationIds)];
    if (wanted.length) {
      const known = await db.query<{ id: string }>("select id from locations where organization_id = $1 and id = any($2::uuid[]) and is_active", [p.orgId, wanted]);
      if (known.rows.length !== wanted.length) throw new CommandError("invalid_input", "One of the chosen studios does not exist in this organization", { locationIds: "Choose studios from the list" });
    }
    if (limit) {
      if (wanted.some((id) => !limit.includes(id))) throw new CommandError("out_of_scope", "You can only target studios you manage", { locationIds: "Choose your own studio(s)" });
      locationIds = wanted.length ? wanted : limit;
    } else locationIds = wanted;
    triggerRule = { ...WIN_BACK_PRESETS[v.winBackTrigger!].rule };
  }

  const channels = [...new Set(v.channels)];
  const key = v.objective;
  for (const ch of channels)
    if (!(await templateAvailable(db, p.orgId, key, ch)))
      throw new CommandError("no_template", `There is no ${ch} message template for ${v.objective.replace("_", " ")} campaigns. Add one under Templates first.`, { channels: `No ${ch} template` });

  let scheduledAt: Date | null = null;
  if (v.scheduledAt) {
    scheduledAt = parseLocalDateTime(v.scheduledAt, tz);
    if (scheduledAt.getTime() <= now.getTime()) throw new CommandError("invalid_input", "The scheduled time is in the past", { scheduledAt: "Pick a future time" });
    if (startsAt) {
      const { cfg: occ } = await loadOccupancyConfig(db, p.orgId);
      if (scheduledAt.getTime() > addHours(startsAt, -occ.minNoticeHours).getTime())
        throw new CommandError("invalid_input", `Messages stop ${occ.minNoticeHours} hour(s) before a class starts, so the start time must be earlier than that`, { scheduledAt: "Pick an earlier time" });
    }
  }

  const id = await withActor(db, actorOf(p), async (tx) => {
    const cid = await createCampaign(tx, {
      organizationId: p.orgId, name: v.name, objective: v.objective, locationIds, channels, triggerRule, incentive, templateKey: key,
      targetClassId, holdoutPct: v.holdoutPct, scheduledAt, createdBy: p.userId, status: "draft",
    });
    await audit(tx, {
      organizationId: p.orgId, actor: actorOf(p), action: "campaign.created", entityType: "campaign", entityId: cid,
      metadata: { objective: v.objective, channels, holdout_pct: v.holdoutPct, scheduled: Boolean(scheduledAt) },
    });
    return cid;
  });
  return { id };
}

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

export async function buildRecipientsCommand(db: Database, p: StaffPrincipal, campaignId: string, now = new Date()): Promise<RecipientPreview> {
  need(p, "campaigns.manage");
  const c = await loadOwned(db, p, campaignId);
  const preview = await buildCampaignRecipients(db, { organizationId: p.orgId, campaignId: c.id, now });
  await audit(db, {
    organizationId: p.orgId, actor: actorOf(p), action: "campaign.recipients_built", entityType: "campaign", entityId: c.id,
    metadata: { eligible: preview.eligible, holdout: preview.holdout, excluded: preview.excluded },
  });
  return preview;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

async function move(db: Database, p: StaffPrincipal, c: CampaignRow, to: CampaignStatus, reason?: string) {
  // The engine's own transition table is the authority; it also writes the audit record.
  // Runs as the trusted server context (it must suppress queued notifications on cancel) with the staff actor recorded.
  return db.transaction((tx) => transitionCampaign(tx, { organizationId: p.orgId, campaignId: c.id, to, actor: actorOf(p), reason: reason?.slice(0, 200) }));
}

export async function submitForApprovalCommand(db: Database, p: StaffPrincipal, campaignId: string): Promise<{ eligible: number }> {
  need(p, "campaigns.manage");
  const c = await loadOwned(db, p, campaignId);
  if (c.status !== "draft") throw new CommandError("invalid_transition", `Only a draft can be submitted (this one is ${c.status.replace("_", " ")}).`);
  const eligible = await eligibleCount(db, p, c.id);
  if (eligible === 0) throw new CommandError("no_recipients", "Build the recipient list first. A campaign with nobody eligible cannot be submitted.");
  await move(db, p, c, "pending_approval");
  return { eligible };
}

export async function approveCampaignCommand(db: Database, p: StaffPrincipal, campaignId: string): Promise<{ eligible: number }> {
  need(p, "campaigns.approve");
  const c = await loadOwned(db, p, campaignId);
  if (c.status !== "pending_approval") throw new CommandError("invalid_transition", `Only a campaign awaiting approval can be approved (this one is ${c.status.replace("_", " ")}).`);
  const eligible = await eligibleCount(db, p, c.id);
  if (eligible === 0) throw new CommandError("no_recipients", "Build the recipient list first so the approver can review who would be messaged.");
  await move(db, p, c, "approved");
  return { eligible };
}

/**
 * The engine records a bonus-stamp promise in the message text but does not create the promotion that
 * honours it. Without a promotion, "earn 2x stamps" would be a promise nothing keeps. This creates it
 * (idempotently, linked through campaigns.promotion_id) when a quiet-class campaign is started.
 */
async function ensurePromotion(db: Database, p: StaffPrincipal, c: CampaignRow, now: Date): Promise<{ id: string; activatedNow: boolean } | null> {
  const multiplier = c.incentive.multiplier;
  if (c.objective !== "quiet_class" || !c.target_class_id || !multiplier || multiplier < 2) return null;
  const facts = await loadClassFacts(db, p.orgId, c.target_class_id);
  if (!facts) throw new CommandError("not_found", "The target class no longer exists.");

  if (c.promotion_id) {
    const cur = await db.query<{ status: string }>("select status from promotions where id = $1 and organization_id = $2", [c.promotion_id, p.orgId]);
    if (cur.rows[0]) {
      if (cur.rows[0].status === "active") return { id: c.promotion_id, activatedNow: false };
      await db.query("update promotions set status = 'active' where id = $1 and organization_id = $2 and status in ('draft', 'ended')", [c.promotion_id, p.orgId]);
      return { id: c.promotion_id, activatedNow: true };
    }
  }
  const { tz } = await loadMessagingContext(db, p.orgId);
  const when = formatLocal(facts.startsAt, tz, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
  const ends = await db.query<{ ends_at: Date }>("select ends_at from classes where id = $1 and organization_id = $2", [facts.classId, p.orgId]);
  const terms = `Earn ${multiplier}x loyalty stamps for attending ${facts.className} at ${facts.locationName} on ${when}. Book this class while the promotion is open and check in to receive the bonus. Subject to the loyalty program terms and its maximum stamp multiplier.`;
  const ins = await db.query<{ id: string }>(
    // member_eligibility.campaign_recipients: only members this campaign actually invited can earn the bonus
    // (enforced by enrollReservationInPromotions): the promise is made to the people who were told about it.
    `insert into promotions (organization_id, name, status, starts_at, ends_at, class_selector, min_action, multiplier, terms, campaign_id, member_eligibility)
     values ($1, $2, 'active', $3, $4, $5::jsonb, 'reservation_after_start', $6, $7, $8, '{"campaign_recipients": true}'::jsonb) returning id`,
    [p.orgId, `Campaign: ${c.name}`.slice(0, 200), now.toISOString(), (ends.rows[0]?.ends_at ?? facts.startsAt).toISOString(), JSON.stringify({ class_ids: [facts.classId] }), multiplier, terms, c.id]);
  await db.query("update campaigns set promotion_id = $2 where id = $1 and organization_id = $3", [c.id, ins.rows[0].id, p.orgId]);
  await audit(db, { organizationId: p.orgId, actor: actorOf(p), action: "campaign.promotion_created", entityType: "campaign", entityId: c.id, metadata: { promotion_id: ins.rows[0].id, multiplier } });
  return { id: ins.rows[0].id, activatedNow: true };
}

export async function queueCampaignCommand(db: Database, p: StaffPrincipal, campaignId: string, now = new Date()): Promise<{ queued: number }> {
  need(p, "campaigns.manage");
  const c = await loadOwned(db, p, campaignId);
  if (!["approved", "scheduled", "running"].includes(c.status)) throw new CommandError("not_approved", "A campaign must be approved before its messages are queued.");
  // A first queue needs someone to message. A repeat call on a running campaign is the engine's idempotent no-op.
  if (c.status === "approved" && (await eligibleCount(db, p, c.id)) === 0) throw new CommandError("no_recipients", "Nobody is eligible. Refresh the recipient list first.");

  // Promotion is activated BEFORE messages exist, so a member can never be promised a bonus that is not yet live.
  const promo = await ensurePromotion(db, p, c, now);
  try {
    return await queueCampaign(db, { organizationId: p.orgId, campaignId: c.id, actor: actorOf(p), now });
  } catch (e) {
    if (promo?.activatedNow) await db.query("update promotions set status = 'draft' where id = $1 and organization_id = $2 and status = 'active'", [promo.id, p.orgId]);
    throw e;
  }
}

export const pauseCampaignCommand = async (db: Database, p: StaffPrincipal, id: string, reason?: string) => {
  need(p, "campaigns.manage");
  await move(db, p, await loadOwned(db, p, id), "paused", reason ?? "Paused by staff");
};

export const resumeCampaignCommand = async (db: Database, p: StaffPrincipal, id: string) => {
  need(p, "campaigns.manage");
  await move(db, p, await loadOwned(db, p, id), "running");
};

/**
 * Cancelling stops NEW messages (queued ones are suppressed) and closes the promotion to new bookings.
 * Bonus stamps already promised (promotion enrollments) are deliberately left intact.
 */
export async function cancelCampaignCommand(db: Database, p: StaffPrincipal, id: string, reason?: string): Promise<void> {
  need(p, "campaigns.manage");
  const c = await loadOwned(db, p, id);
  await move(db, p, c, "canceled", reason ?? "Canceled by staff");
  if (c.promotion_id) {
    const r = await db.query("update promotions set status = 'canceled' where id = $1 and organization_id = $2 and status in ('draft', 'active')", [c.promotion_id, p.orgId]);
    if (r.rowCount > 0) await audit(db, { organizationId: p.orgId, actor: actorOf(p), action: "campaign.promotion_closed", entityType: "campaign", entityId: c.id, metadata: { promotion_id: c.promotion_id } });
  }
}

export interface DeliveryRun {
  dispatched: Record<string, number>;
  completedCampaigns: number;
  /** Messages still waiting (scheduled for later, e.g. held out of quiet hours). */
  queuedRemaining: number;
  nextDueAt: Date | null;
}

export async function runDeliveryCommand(
  db: Database, p: StaffPrincipal, opts: { now?: Date; providers?: ProviderSet } = {},
): Promise<DeliveryRun> {
  need(p, "campaigns.manage");
  const res = await processCampaignQueue(db, { organizationId: p.orgId, now: opts.now, providers: opts.providers });
  const left = await db.query<{ n: number; next: Date | null }>(
    "select count(*)::int n, min(scheduled_for) next from notifications where organization_id = $1 and status = 'queued'", [p.orgId]);
  await audit(db, {
    organizationId: p.orgId, actor: actorOf(p), action: "campaign.delivery_run", entityType: "organization", entityId: p.orgId,
    metadata: { ...res.dispatched, completed_campaigns: res.completedCampaigns, queued_remaining: left.rows[0].n },
  });
  return { ...res, queuedRemaining: left.rows[0].n, nextDueAt: left.rows[0].next };
}
