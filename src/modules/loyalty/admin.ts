import { z } from "zod";
import type { Database, Queryable } from "@/lib/database/types";
import { withActor, type Actor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { zonedToUtc } from "@/lib/time";
import { getActiveProgram, lookupReward, redeemReward, requeueIneligibleEvaluations, type RedeemError, type RewardLookup } from "./service";
import { normalizeRedemptionCode } from "./rules";

/**
 * Staff-facing loyalty administration and the front-desk redemption desk.
 *
 * Read helpers take a Queryable (run them through withActor so RLS applies). Mutations take
 * the acting staff member and write an audit record in the same transaction. Permission
 * checks (rewards.manage / rewards.redeem) are made by the caller (server actions call
 * assertStaff first); the database independently limits writes to the right roles.
 */

type StaffActor = Extract<Actor, { kind: "staff" }>;

/**
 * Runs queries one after another on a single transaction handle. A pg client executes one query at a
 * time: issuing several at once is deprecated (and removed in pg 9), so callers that used to
 * Promise.all over one handle use this instead.
 */
export async function inOrder<T extends readonly (() => Promise<unknown>)[]>(tasks: [...T]): Promise<{ [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  const out: unknown[] = [];
  for (const t of tasks) out.push(await t());
  return out as { [K in keyof T]: Awaited<ReturnType<T[K]>> };
}

export class AdminError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Form helpers
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

/** FormData -> plain object. Keys that appear more than once become arrays (multi-selects, checkbox groups). */
export function formDataToObject(fd: FormData): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(fd.keys())) {
    const all = fd.getAll(key).filter((v): v is string => typeof v === "string");
    out[key] = all.length > 1 ? all : (all[0] ?? "");
  }
  return out;
}

/** Field -> first message, for re-rendering a form after a validation failure. */
export function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of err.issues) {
    const k = String(i.path[0] ?? "form");
    out[k] ??= i.message;
  }
  return out;
}

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const intField = (min: number, max: number, label = "Value") =>
  z.preprocess(emptyToUndefined, z.coerce.number({ error: `${label} must be a whole number` }).int(`${label} must be a whole number`).min(min, `${label} must be at least ${min}`).max(max, `${label} must be at most ${max}`));
const optionalInt = (min: number, max: number, label = "Value") =>
  z.preprocess(emptyToUndefined, z.coerce.number({ error: `${label} must be a whole number` }).int(`${label} must be a whole number`).min(min, `${label} must be at least ${min}`).max(max, `${label} must be at most ${max}`).optional());
const checkbox = z.preprocess((v) => v === "on" || v === "true" || v === true || v === "1", z.boolean());
const toList = (v: unknown) => (v === undefined || v === "" ? [] : Array.isArray(v) ? v : [v]);
const uuidList = z.preprocess(toList, z.array(z.string().regex(UUID, "Invalid selection")).max(100));
/** "6.50" -> 650. Strict: at most two decimals, no signs or separators. */
export const dollarsToCents = (d: string) => Math.round(Number.parseFloat(d) * 100);
const dollars = (label: string) =>
  z.preprocess(emptyToUndefined, z.string({ error: `${label} is required` }).trim().regex(/^\d{1,6}(\.\d{1,2})?$/, `${label}: enter dollars like 6.50`)).transform(dollarsToCents);

// ---------------------------------------------------------------------------
// Redemption desk: input parsing, lookup and lists
// ---------------------------------------------------------------------------

export type DeskRef = { token: string } | { code: string };

/**
 * One input accepts a typed short code or a scanned QR token (keyboard-wedge scanners type
 * text). Tokens are `<payload>.<signature>` so they always contain a '.'; codes never do.
 * A QR that encodes a URL is unwrapped (?token= / ?t= / last path segment).
 */
export function parseRedemptionInput(raw: string): DeskRef | null {
  let s = raw.trim();
  if (!s || s.length > 2048) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = (u.searchParams.get("token") ?? u.searchParams.get("t") ?? u.pathname.split("/").filter(Boolean).pop() ?? "").trim();
    } catch {
      return null;
    }
    if (!s) return null;
  }
  if (s.includes(".")) return { token: s.replace(/\s+/g, "") };
  const code = normalizeRedemptionCode(s);
  return code ? { code } : null;
}

/** A distinct, human message for every way a redemption can fail. */
export const REDEEM_ERROR_MESSAGES: Record<RedeemError, { title: string; detail: string }> = {
  already_redeemed: { title: "Already redeemed", detail: "This reward has already been redeemed and cannot be redeemed twice. Do not hand over another item." },
  expired: { title: "Reward expired", detail: "This reward passed its expiry date. It cannot be redeemed. A manager can adjust stamps if the member should be compensated." },
  voided: { title: "Reward voided", detail: "This reward was voided (for example because the stamps behind it were reversed). It cannot be redeemed." },
  wrong_location: { title: "Not valid at this studio", detail: "This reward is restricted to other studios. Pick a studio where it is valid, or send the member there." },
  token_expired: { title: "QR code expired", detail: "QR codes only last 15 minutes. Ask the member to refresh their reward screen and scan again, or type the short code instead." },
  invalid_token: { title: "QR code not recognised", detail: "That QR code is not valid for this organization. Scan it again, or type the short code instead." },
  not_found: { title: "No reward found", detail: "No reward matches that code. Check for typos (letters and numbers only) or ask the member for the QR code." },
  forbidden: { title: "Not permitted", detail: "You are not allowed to redeem this reward at that studio. Choose one of your own studios or ask a manager." },
};

export interface DeskLookup {
  reward: RewardLookup;
  /** null = valid at every studio. */
  studioRestriction: { id: string; name: string }[] | null;
}

/** Read-only validation shown before staff confirm. Never changes any state. */
export async function lookupForDesk(
  db: Database, actor: StaffActor, input: { organizationId: string; ref: DeskRef; now?: Date },
): Promise<{ ok: true; lookup: DeskLookup } | { ok: false; error: RedeemError }> {
  const res = await lookupReward(db, actor, { organizationId: input.organizationId, ...input.ref, now: input.now });
  if (!res.ok) return res;
  // Studio names are not sensitive and a restricted staff member must still learn WHICH studios are valid,
  // so this read is system-level but pinned to the already-authorised reward and organization.
  const { rows } = await db.query<{ id: string | null; name: string | null; restricted: boolean }>(
    `select l.id, l.name, (rr.applicable_location_ids is not null) as restricted
       from issued_rewards ir join reward_rules rr on rr.id = ir.reward_rule_id
       left join locations l on l.id = any(rr.applicable_location_ids) and l.organization_id = ir.organization_id
      where ir.id = $1 and ir.organization_id = $2 order by l.name`,
    [res.reward.issuedRewardId, input.organizationId]);
  const restricted = rows.some((r) => r.restricted);
  return { ok: true, lookup: { reward: res.reward, studioRestriction: restricted ? rows.filter((r) => r.id).map((r) => ({ id: r.id!, name: r.name! })) : null } };
}

/** Redeems through the one audited, race-safe service path. */
export { redeemReward };

export interface RedemptionRow {
  id: string; redeemedAt: Date; memberFirstName: string; reward: string; rewardType: string; studio: string; staffName: string;
  method: string; fulfillmentCostCents: number; taskStatus: string | null;
}

export async function listRecentRedemptions(tx: Queryable, i: { organizationId: string; limit?: number; locationIds?: string[] }): Promise<RedemptionRow[]> {
  const { rows } = await tx.query<{
    id: string; redeemed_at: Date; first_name: string; reward: string; reward_type: string; studio: string; staff: string;
    method: string; cost: number; task_status: string | null;
  }>(
    `select rd.id, rd.redeemed_at, m.first_name, rr.name as reward, rr.reward_type, l.name as studio, su.full_name as staff,
            rd.method, rd.fulfillment_cost_cents as cost, ft.status as task_status
       from reward_redemptions rd
       join members m on m.id = rd.member_id
       join reward_rules rr on rr.id = rd.reward_rule_id
       join locations l on l.id = rd.location_id
       join staff_users su on su.id = rd.staff_user_id
       left join lateral (select status from fulfillment_tasks where issued_reward_id = rd.issued_reward_id order by created_at desc limit 1) ft on true
      where rd.organization_id = $1 and ($2::uuid[] is null or rd.location_id = any($2::uuid[]))
      order by rd.redeemed_at desc, rd.id limit $3`,
    [i.organizationId, i.locationIds?.length ? i.locationIds : null, i.limit ?? 10]);
  return rows.map((r) => ({ id: r.id, redeemedAt: r.redeemed_at, memberFirstName: r.first_name, reward: r.reward, rewardType: r.reward_type, studio: r.studio,
    staffName: r.staff, method: r.method, fulfillmentCostCents: r.cost, taskStatus: r.task_status }));
}

export interface FulfillmentTaskRow {
  id: string; taskType: string; instructions: string; createdAt: Date; memberFirstName: string; reward: string; studio: string | null; redeemedAt: Date | null;
}

export async function listOpenFulfillmentTasks(tx: Queryable, i: { organizationId: string; limit?: number; locationIds?: string[] }): Promise<FulfillmentTaskRow[]> {
  const { rows } = await tx.query<{
    id: string; task_type: string; instructions: string; created_at: Date; first_name: string; reward: string; studio: string | null; redeemed_at: Date | null;
  }>(
    `select ft.id, ft.task_type, ft.instructions, ft.created_at, m.first_name, rr.name as reward, l.name as studio, rd.redeemed_at
       from fulfillment_tasks ft
       join issued_rewards ir on ir.id = ft.issued_reward_id
       join reward_rules rr on rr.id = ir.reward_rule_id
       join members m on m.id = ft.member_id
       left join reward_redemptions rd on rd.issued_reward_id = ir.id
       left join locations l on l.id = rd.location_id
      where ft.organization_id = $1 and ft.status = 'open' and ($2::uuid[] is null or rd.location_id = any($2::uuid[]))
      order by ft.created_at, ft.id limit $3`,
    [i.organizationId, i.locationIds?.length ? i.locationIds : null, i.limit ?? 25]);
  return rows.map((r) => ({ id: r.id, taskType: r.task_type, instructions: r.instructions, createdAt: r.created_at, memberFirstName: r.first_name,
    reward: r.reward, studio: r.studio, redeemedAt: r.redeemed_at }));
}

/** Marks a task done (conditional update: only an open task can be completed, exactly once). */
export async function completeFulfillmentTask(
  tx: Queryable, actor: StaffActor, i: { organizationId: string; taskId: string; locationIds?: string[]; now?: Date },
): Promise<void> {
  if (!isUuid(i.taskId)) throw new AdminError("not_found", "Task not found");
  const now = (i.now ?? new Date()).toISOString();
  const { rows } = await tx.query<{ id: string; issued_reward_id: string }>(
    `update fulfillment_tasks ft set status = 'done', completed_by = $3, completed_at = $4
      where ft.id = $1 and ft.organization_id = $2 and ft.status = 'open'
        and ($5::uuid[] is null or exists (select 1 from reward_redemptions rd where rd.issued_reward_id = ft.issued_reward_id and rd.location_id = any($5::uuid[])))
      returning ft.id, ft.issued_reward_id`,
    [i.taskId, i.organizationId, actor.userId, now, i.locationIds?.length ? i.locationIds : null]);
  if (rows.length === 0) {
    const cur = await tx.query<{ status: string }>("select status from fulfillment_tasks where id = $1 and organization_id = $2", [i.taskId, i.organizationId]);
    if (cur.rows[0]?.status === "done") throw new AdminError("already_done", "This task was already marked done.");
    if (cur.rows[0]?.status === "canceled") throw new AdminError("canceled", "This task was canceled.");
    throw new AdminError("not_found", "Task not found.");
  }
  await audit(tx, { organizationId: i.organizationId, actor, action: "fulfillment.completed", entityType: "fulfillment_task", entityId: rows[0].id,
    metadata: { issued_reward_id: rows[0].issued_reward_id } });
}

export const ISSUED_STATUS_FILTERS = ["available", "redeemed", "expired", "voided"] as const;
export type IssuedStatusFilter = (typeof ISSUED_STATUS_FILTERS)[number];

export interface IssuedRewardRow {
  id: string; memberFirstName: string; reward: string; rewardType: string; status: IssuedStatusFilter; issuedAt: Date; expiresAt: Date | null;
  redeemedAt: Date | null; studio: string | null; staffFulfilment: boolean;
}

/**
 * Issued rewards, newest first. "expired" includes rewards still marked available whose expiry has
 * passed (the nightly job has not flipped them yet): they cannot be redeemed, so they are not "available".
 * Redemption codes are deliberately NOT returned: a code is a bearer credential.
 */
export async function listIssuedRewards(
  tx: Queryable, i: { organizationId: string; status?: IssuedStatusFilter; page?: number; pageSize?: number; now: Date },
): Promise<{ rows: IssuedRewardRow[]; total: number; page: number; pageSize: number; pages: number }> {
  const pageSize = Math.min(100, Math.max(1, i.pageSize ?? 25));
  const requested = Math.max(1, Math.floor(i.page ?? 1));
  const base = `with r as (
      select ir.*, case when ir.status = 'available' and ir.expires_at is not null and ir.expires_at <= $3 then 'expired' else ir.status end as eff
        from issued_rewards ir where ir.organization_id = $1)`;
  const total = (await tx.query<{ n: number }>(`${base} select count(*)::int n from r where ($2::text is null or r.eff = $2)`, [i.organizationId, i.status ?? null, i.now.toISOString()])).rows[0].n;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requested, pages);
  const { rows } = await tx.query<{
    id: string; first_name: string; reward: string; reward_type: string; eff: IssuedStatusFilter; issued_at: Date; expires_at: Date | null;
    redeemed_at: Date | null; studio: string | null; staff: boolean;
  }>(
    `${base}
     select r.id, m.first_name, rr.name as reward, rr.reward_type, r.eff, r.issued_at, r.expires_at, rd.redeemed_at, l.name as studio, rr.requires_staff_fulfillment as staff
       from r join members m on m.id = r.member_id join reward_rules rr on rr.id = r.reward_rule_id
       left join reward_redemptions rd on rd.issued_reward_id = r.id left join locations l on l.id = rd.location_id
      where ($2::text is null or r.eff = $2)
      order by r.issued_at desc, r.id limit $4 offset $5`,
    [i.organizationId, i.status ?? null, i.now.toISOString(), pageSize, (page - 1) * pageSize]);
  return {
    rows: rows.map((r) => ({ id: r.id, memberFirstName: r.first_name, reward: r.reward, rewardType: r.reward_type, status: r.eff, issuedAt: r.issued_at,
      expiresAt: r.expires_at, redeemedAt: r.redeemed_at, studio: r.studio, staffFulfilment: r.staff })),
    total, page, pageSize, pages,
  };
}

// ---------------------------------------------------------------------------
// Reward rules
// ---------------------------------------------------------------------------

export const REWARD_TYPES = ["grip_socks", "merchandise", "guest_pass", "complimentary_class", "retail_discount", "custom_experience", "custom"] as const;
export const REWARD_TYPE_LABELS: Record<(typeof REWARD_TYPES)[number], string> = {
  grip_socks: "Grip socks", merchandise: "Merchandise", guest_pass: "Guest pass", complimentary_class: "Complimentary class",
  retail_discount: "Retail discount", custom_experience: "Custom experience", custom: "Custom",
};

export const rewardRuleSchema = z.object({
  name: z.string({ error: "Name is required" }).trim().min(2, "Name must be at least 2 characters").max(80, "Name must be at most 80 characters"),
  description: z.preprocess(emptyToUndefined, z.string().trim().max(500, "Description must be at most 500 characters").optional()),
  rewardType: z.enum(REWARD_TYPES, { error: "Choose a reward type" }),
  milestoneStamps: intField(1, 100, "Milestone"),
  repeatEachCycle: checkbox,
  fulfillmentCost: dollars("Fulfillment cost"),
  retailValue: dollars("Retail value"),
  expirationDays: optionalInt(1, 3650, "Expiry days"),
  inventory: optionalInt(0, 1_000_000, "Inventory"),
  locationIds: uuidList,
  requiresStaffFulfillment: checkbox,
  isActive: checkbox,
}).transform(({ fulfillmentCost, retailValue, ...rest }) => ({ ...rest, fulfillmentCostCents: fulfillmentCost, retailValueCents: retailValue }));
export type RewardRuleInput = z.output<typeof rewardRuleSchema>;

export interface RewardRuleView {
  id: string; name: string; description: string | null; rewardType: string; milestoneStamps: number; repeatEachCycle: boolean;
  applicableLocationIds: string[] | null; fulfillmentCostCents: number; retailValueCents: number; expirationDays: number | null;
  inventoryRemaining: number | null; requiresStaffFulfillment: boolean; isActive: boolean; issuedCount: number; redeemedCount: number;
}

export async function listRewardRules(tx: Queryable, organizationId: string): Promise<RewardRuleView[]> {
  const { rows } = await tx.query<{
    id: string; name: string; description: string | null; reward_type: string; milestone_stamps: number; repeat_each_cycle: boolean;
    applicable_location_ids: string[] | null; fulfillment_cost_cents: number; retail_value_cents: number; expiration_days: number | null;
    inventory_remaining: number | null; requires_staff_fulfillment: boolean; is_active: boolean; issued: number; redeemed: number;
  }>(
    `select rr.id, rr.name, rr.description, rr.reward_type, rr.milestone_stamps, rr.repeat_each_cycle, rr.applicable_location_ids,
            rr.fulfillment_cost_cents, rr.retail_value_cents, rr.expiration_days, rr.inventory_remaining, rr.requires_staff_fulfillment, rr.is_active,
            (select count(*)::int from issued_rewards ir where ir.reward_rule_id = rr.id) as issued,
            (select count(*)::int from issued_rewards ir where ir.reward_rule_id = rr.id and ir.status = 'redeemed') as redeemed
       from reward_rules rr join loyalty_programs p on p.id = rr.program_id and p.status = 'active'
      where rr.organization_id = $1 order by rr.milestone_stamps, rr.name`, [organizationId]);
  return rows.map((r) => ({ id: r.id, name: r.name, description: r.description, rewardType: r.reward_type, milestoneStamps: r.milestone_stamps,
    repeatEachCycle: r.repeat_each_cycle, applicableLocationIds: r.applicable_location_ids, fulfillmentCostCents: r.fulfillment_cost_cents,
    retailValueCents: r.retail_value_cents, expirationDays: r.expiration_days, inventoryRemaining: r.inventory_remaining,
    requiresStaffFulfillment: r.requires_staff_fulfillment, isActive: r.is_active, issuedCount: r.issued, redeemedCount: r.redeemed }));
}

/** Every id must be a studio / class type of THIS organization. */
async function assertOwnIds(tx: Queryable, table: "locations" | "class_types", organizationId: string, ids: string[], label: string) {
  if (ids.length === 0) return;
  const unique = [...new Set(ids)];
  const { rows } = await tx.query<{ n: number }>(`select count(*)::int n from ${table} where organization_id = $1 and id = any($2::uuid[])`, [organizationId, unique]);
  if (rows[0].n !== unique.length) throw new AdminError("unknown_reference", `One or more selected ${label} do not exist in this organization.`);
}

async function requireProgram(tx: Queryable, organizationId: string) {
  const program = await getActiveProgram(tx, organizationId);
  if (!program) throw new AdminError("no_program", "There is no active loyalty program.");
  return program;
}

function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of Object.keys(after)) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) changed[k] = { from: before[k], to: after[k] };
  return changed;
}

/**
 * Edits a reward rule. Cost and retail value are snapshotted onto each reward when it is ISSUED,
 * so editing them never rewrites history or outstanding liability: it applies to future issuance.
 */
export async function updateRewardRule(
  tx: Queryable, actor: StaffActor, i: { organizationId: string; ruleId: string; values: RewardRuleInput },
): Promise<{ changed: string[] }> {
  if (!isUuid(i.ruleId)) throw new AdminError("not_found", "Reward rule not found.");
  const program = await requireProgram(tx, i.organizationId);
  const { rows } = await tx.query<{
    name: string; description: string | null; reward_type: string; milestone_stamps: number; repeat_each_cycle: boolean; applicable_location_ids: string[] | null;
    fulfillment_cost_cents: number; retail_value_cents: number; expiration_days: number | null; inventory_remaining: number | null;
    requires_staff_fulfillment: boolean; is_active: boolean;
  }>("select * from reward_rules where id = $1 and organization_id = $2 and program_id = $3 for update", [i.ruleId, i.organizationId, program.id]);
  const cur = rows[0];
  if (!cur) throw new AdminError("not_found", "Reward rule not found.");
  const v = i.values;
  if (v.milestoneStamps > program.cycle_length)
    throw new AdminError("milestone_exceeds_cycle", `The milestone (${v.milestoneStamps}) cannot be higher than the card length (${program.cycle_length} stamps).`);
  await assertOwnIds(tx, "locations", i.organizationId, v.locationIds, "studios");

  const loc = v.locationIds.length ? [...new Set(v.locationIds)] : null;
  await tx.query(
    `update reward_rules set name = $3, description = $4, reward_type = $5, milestone_stamps = $6, repeat_each_cycle = $7, applicable_location_ids = $8::uuid[],
            fulfillment_cost_cents = $9, retail_value_cents = $10, expiration_days = $11, inventory_remaining = $12, requires_staff_fulfillment = $13, is_active = $14
      where id = $1 and organization_id = $2`,
    [i.ruleId, i.organizationId, v.name, v.description ?? null, v.rewardType, v.milestoneStamps, v.repeatEachCycle, loc, v.fulfillmentCostCents,
      v.retailValueCents, v.expirationDays ?? null, v.inventory ?? null, v.requiresStaffFulfillment, v.isActive]);

  const changed = diff(
    { name: cur.name, reward_type: cur.reward_type, milestone_stamps: cur.milestone_stamps, repeat_each_cycle: cur.repeat_each_cycle,
      location_ids: cur.applicable_location_ids, fulfillment_cost_cents: cur.fulfillment_cost_cents, retail_value_cents: cur.retail_value_cents,
      expiration_days: cur.expiration_days, inventory_remaining: cur.inventory_remaining, requires_staff_fulfillment: cur.requires_staff_fulfillment, is_active: cur.is_active,
      description: cur.description ?? null },
    { name: v.name, reward_type: v.rewardType, milestone_stamps: v.milestoneStamps, repeat_each_cycle: v.repeatEachCycle, location_ids: loc,
      fulfillment_cost_cents: v.fulfillmentCostCents, retail_value_cents: v.retailValueCents, expiration_days: v.expirationDays ?? null,
      inventory_remaining: v.inventory ?? null, requires_staff_fulfillment: v.requiresStaffFulfillment, is_active: v.isActive, description: v.description ?? null });
  const { description, ...auditable } = changed;
  await audit(tx, { organizationId: i.organizationId, actor, action: "loyalty.reward_rule_updated", entityType: "reward_rule", entityId: i.ruleId,
    metadata: { changed: auditable, description_changed: description !== undefined } });
  return { changed: Object.keys(changed) };
}

export async function createRewardRule(
  tx: Queryable, actor: StaffActor, i: { organizationId: string; values: RewardRuleInput },
): Promise<{ id: string }> {
  const program = await requireProgram(tx, i.organizationId);
  const v = i.values;
  if (v.milestoneStamps > program.cycle_length)
    throw new AdminError("milestone_exceeds_cycle", `The milestone (${v.milestoneStamps}) cannot be higher than the card length (${program.cycle_length} stamps).`);
  await assertOwnIds(tx, "locations", i.organizationId, v.locationIds, "studios");
  const { rows } = await tx.query<{ id: string }>(
    `insert into reward_rules (organization_id, program_id, name, description, reward_type, milestone_stamps, repeat_each_cycle, applicable_location_ids,
                               fulfillment_cost_cents, retail_value_cents, expiration_days, inventory_remaining, requires_staff_fulfillment, is_active)
     values ($1,$2,$3,$4,$5,$6,$7,$8::uuid[],$9,$10,$11,$12,$13,$14) returning id`,
    [i.organizationId, program.id, v.name, v.description ?? null, v.rewardType, v.milestoneStamps, v.repeatEachCycle,
      v.locationIds.length ? [...new Set(v.locationIds)] : null, v.fulfillmentCostCents, v.retailValueCents, v.expirationDays ?? null, v.inventory ?? null,
      v.requiresStaffFulfillment, v.isActive]);
  await audit(tx, { organizationId: i.organizationId, actor, action: "loyalty.reward_rule_created", entityType: "reward_rule", entityId: rows[0].id,
    metadata: { milestone_stamps: v.milestoneStamps, reward_type: v.rewardType, fulfillment_cost_cents: v.fulfillmentCostCents, retail_value_cents: v.retailValueCents } });
  return { id: rows[0].id };
}

// ---------------------------------------------------------------------------
// Program settings
// ---------------------------------------------------------------------------

export const MEMBERSHIP_TYPES = ["unlimited", "class_pack", "intro_offer", "drop_in", "other"] as const;

export const programSchema = z.object({
  name: z.string({ error: "Name is required" }).trim().min(2, "Name must be at least 2 characters").max(80, "Name must be at most 80 characters"),
  stampsPerClass: intField(1, 10, "Stamps per class"),
  cycleLength: intField(1, 100, "Card length"),
  maxStampMultiplier: intField(1, 10, "Maximum multiplier"),
  membershipTypes: z.preprocess(toList, z.array(z.enum(MEMBERSHIP_TYPES))),
  classTypeIds: uuidList,
  locationIds: uuidList,
  bookingChannels: z.preprocess(
    (v) => (typeof v === "string" ? v.split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean) : toList(v)),
    z.array(z.string().regex(/^[a-z0-9_-]{1,30}$/, "Booking channels may use letters, numbers, - and _")).max(10)),
  historicalCreditEnabled: checkbox,
  historicalCreditCutoff: z.preprocess(emptyToUndefined, z.iso.date("Enter a valid cutoff date").optional()),
}).superRefine((v, ctx) => {
  if (v.historicalCreditEnabled && !v.historicalCreditCutoff)
    ctx.addIssue({ code: "custom", path: ["historicalCreditCutoff"], message: "A cutoff date is required when historical credit is on." });
});
export type ProgramInput = z.output<typeof programSchema>;

export interface ProgramView {
  id: string; name: string; cycleLength: number; stampsPerClass: number; maxStampMultiplier: number; historicalCreditEnabled: boolean;
  historicalCreditCutoff: string | null;
  eligibility: { membership_types?: string[]; class_type_ids?: string[]; location_ids?: string[]; booking_channels?: string[] };
  terms: string | null;
}

export async function loadProgramView(tx: Queryable, organizationId: string): Promise<ProgramView | null> {
  const { rows } = await tx.query<{
    id: string; name: string; cycle_length: number; stamps_per_class: number; max_stamp_multiplier: number; historical_credit_enabled: boolean;
    cutoff: string | null; eligibility: ProgramView["eligibility"] | null; terms: string | null;
  }>(
    `select id, name, cycle_length, stamps_per_class, max_stamp_multiplier, historical_credit_enabled, historical_credit_cutoff::text as cutoff, eligibility, terms
       from loyalty_programs where organization_id = $1 and status = 'active'`, [organizationId]);
  const r = rows[0];
  return r ? { id: r.id, name: r.name, cycleLength: r.cycle_length, stampsPerClass: r.stamps_per_class, maxStampMultiplier: r.max_stamp_multiplier,
    historicalCreditEnabled: r.historical_credit_enabled, historicalCreditCutoff: r.cutoff, eligibility: r.eligibility ?? {}, terms: r.terms } : null;
}

const sorted = (a: string[] | undefined) => [...(a ?? [])].sort();

/**
 * Updates the program, then (when eligibility or historical credit changed) asks the engine to
 * re-evaluate events it previously ruled ineligible. The re-queue touches a table that staff
 * cannot write directly, so it runs as the trusted system context AFTER the staff-authorised
 * change has committed; it is scoped to this organization and audited.
 */
export async function updateProgram(
  db: Database, actor: StaffActor, i: { organizationId: string; values: ProgramInput; now?: Date },
): Promise<{ changed: string[]; requeued: number | null }> {
  const now = i.now ?? new Date();
  const v = i.values;
  const outcome = await withActor(db, actor, async (tx) => {
    const found = await getActiveProgram(tx, i.organizationId);
    if (!found) throw new AdminError("no_program", "There is no active loyalty program.");
    const { rows: locked } = await tx.query("select id from loyalty_programs where id = $1 and organization_id = $2 for update", [found.id, i.organizationId]);
    if (locked.length === 0) throw new AdminError("no_program", "There is no active loyalty program.");

    if (v.historicalCreditEnabled && v.historicalCreditCutoff && v.historicalCreditCutoff > now.toISOString().slice(0, 10))
      throw new AdminError("cutoff_in_future", "The historical credit cutoff cannot be in the future.");
    const maxMilestone = (await tx.query<{ m: number | null }>("select max(milestone_stamps)::int m from reward_rules where program_id = $1 and is_active", [found.id])).rows[0].m;
    if (maxMilestone !== null && maxMilestone > v.cycleLength)
      throw new AdminError("cycle_below_milestone", `A reward milestone is set at ${maxMilestone} stamps; the card cannot be shorter than that. Edit or deactivate that reward first.`);
    const topPromo = (await tx.query<{ m: number | null }>(
      "select max(multiplier)::int m from promotions where organization_id = $1 and status = 'active' and ends_at > $2", [i.organizationId, now.toISOString()])).rows[0].m;
    if (topPromo !== null && topPromo > v.maxStampMultiplier)
      throw new AdminError("multiplier_below_promotion", `An active promotion uses x${topPromo}. Raise the maximum to at least ${topPromo} or end that promotion first.`);
    await assertOwnIds(tx, "locations", i.organizationId, v.locationIds, "studios");
    await assertOwnIds(tx, "class_types", i.organizationId, v.classTypeIds, "class types");

    const eligibility: ProgramView["eligibility"] = {};
    if (v.membershipTypes.length) eligibility.membership_types = sorted(v.membershipTypes);
    if (v.classTypeIds.length) eligibility.class_type_ids = sorted(v.classTypeIds);
    if (v.locationIds.length) eligibility.location_ids = sorted(v.locationIds);
    if (v.bookingChannels.length) eligibility.booking_channels = sorted(v.bookingChannels);
    const cutoff = v.historicalCreditEnabled ? (v.historicalCreditCutoff ?? null) : null;

    const before = found;
    const prevElig = {
      membership_types: sorted(before.eligibility?.membership_types), class_type_ids: sorted(before.eligibility?.class_type_ids),
      location_ids: sorted(before.eligibility?.location_ids), booking_channels: sorted(before.eligibility?.booking_channels),
    };
    const nextElig = {
      membership_types: sorted(eligibility.membership_types), class_type_ids: sorted(eligibility.class_type_ids),
      location_ids: sorted(eligibility.location_ids), booking_channels: sorted(eligibility.booking_channels),
    };
    const changed = diff(
      { name: before.name, stamps_per_class: before.stamps_per_class, cycle_length: before.cycle_length, max_stamp_multiplier: before.max_stamp_multiplier,
        historical_credit_enabled: before.historical_credit_enabled, historical_credit_cutoff: before.historical_credit_cutoff, eligibility: prevElig },
      { name: v.name, stamps_per_class: v.stampsPerClass, cycle_length: v.cycleLength, max_stamp_multiplier: v.maxStampMultiplier,
        historical_credit_enabled: v.historicalCreditEnabled, historical_credit_cutoff: cutoff, eligibility: nextElig });

    await tx.query(
      `update loyalty_programs set name = $3, stamps_per_class = $4, cycle_length = $5, max_stamp_multiplier = $6, historical_credit_enabled = $7,
              historical_credit_cutoff = $8::date, eligibility = $9::jsonb where id = $1 and organization_id = $2`,
      [found.id, i.organizationId, v.name, v.stampsPerClass, v.cycleLength, v.maxStampMultiplier, v.historicalCreditEnabled, cutoff, JSON.stringify(eligibility)]);

    const requeue = "eligibility" in changed || "historical_credit_enabled" in changed || "historical_credit_cutoff" in changed;
    await audit(tx, { organizationId: i.organizationId, actor, action: "loyalty.program_updated", entityType: "loyalty_program", entityId: found.id,
      metadata: { changed, reevaluation_requested: requeue,
        ...(changed.historical_credit_enabled || changed.historical_credit_cutoff ? { retroactive_award_approved_by_administrator: v.historicalCreditEnabled } : {}) } });
    return { changed: Object.keys(changed), requeue };
  });

  let requeued: number | null = null;
  if (outcome.requeue) {
    requeued = await db.transaction(async (tx) => {
      const n = await requeueIneligibleEvaluations(tx, i.organizationId);
      await audit(tx, { organizationId: i.organizationId, actor, action: "loyalty.reevaluation_queued", entityType: "loyalty_program", metadata: { events: n } });
      return n;
    });
  }
  return { changed: outcome.changed, requeued };
}

// ---------------------------------------------------------------------------
// Promotions (double-stamp)
// ---------------------------------------------------------------------------

const LOCAL_DT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const localDateTime = (label: string) => z.string({ error: `${label} is required` }).trim().regex(LOCAL_DT, `${label}: choose a date and time`);

export const promotionSchema = z.object({
  name: z.string({ error: "Name is required" }).trim().min(3, "Name must be at least 3 characters").max(100, "Name must be at most 100 characters"),
  startsAt: localDateTime("Start"),
  endsAt: localDateTime("End"),
  multiplier: intField(2, 10, "Multiplier"),
  maxBonusPerMember: optionalInt(1, 100_000, "Per-member cap"),
  maxBonusTotal: optionalInt(1, 10_000_000, "Total cap"),
  minAction: z.enum(["reservation_after_start", "any_booking"], { error: "Choose who qualifies" }),
  classTypeIds: uuidList,
  locationIds: uuidList,
  terms: z.string({ error: "Published terms are required" }).trim().min(20, "Published terms are required (at least 20 characters)").max(2000, "Terms must be at most 2000 characters"),
});
export type PromotionInput = z.output<typeof promotionSchema>;

const wallTime = (s: string, tz: string) => {
  const [d, t] = s.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return zonedToUtc(y, m, day, h, mi, tz);
};

export async function createPromotion(
  tx: Queryable, actor: StaffActor, i: { organizationId: string; values: PromotionInput; now?: Date },
): Promise<{ id: string }> {
  const now = i.now ?? new Date();
  const v = i.values;
  const program = await requireProgram(tx, i.organizationId);
  if (v.multiplier > program.max_stamp_multiplier)
    throw new AdminError("multiplier_above_program_max", `The program allows at most x${program.max_stamp_multiplier}. Raise the maximum in program settings first.`);
  const tz = (await tx.query<{ timezone: string }>("select timezone from organization_settings where organization_id = $1", [i.organizationId])).rows[0]?.timezone ?? "America/Chicago";
  const startsAt = wallTime(v.startsAt, tz);
  const endsAt = wallTime(v.endsAt, tz);
  if (endsAt <= startsAt) throw new AdminError("bad_window", "The end must be after the start.");
  if (endsAt <= now) throw new AdminError("bad_window", "The end must be in the future.");
  if ((endsAt.getTime() - startsAt.getTime()) / 86_400_000 > 366) throw new AdminError("bad_window", "A promotion can run for at most 366 days.");
  await assertOwnIds(tx, "locations", i.organizationId, v.locationIds, "studios");
  await assertOwnIds(tx, "class_types", i.organizationId, v.classTypeIds, "class types");

  const selector: Record<string, string[]> = {};
  if (v.classTypeIds.length) selector.class_type_ids = [...new Set(v.classTypeIds)];
  if (v.locationIds.length) selector.location_ids = [...new Set(v.locationIds)];
  const { rows } = await tx.query<{ id: string }>(
    `insert into promotions (organization_id, name, status, starts_at, ends_at, class_selector, min_action, multiplier, max_bonus_stamps_per_member, max_bonus_stamps_total, terms)
     values ($1,$2,'active',$3,$4,$5::jsonb,$6,$7,$8,$9,$10) returning id`,
    [i.organizationId, v.name, startsAt.toISOString(), endsAt.toISOString(), JSON.stringify(selector), v.minAction, v.multiplier,
      v.maxBonusPerMember ?? null, v.maxBonusTotal ?? null, v.terms]);
  await audit(tx, { organizationId: i.organizationId, actor, action: "promotion.created", entityType: "promotion", entityId: rows[0].id,
    metadata: { multiplier: v.multiplier, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), min_action: v.minAction,
      max_bonus_per_member: v.maxBonusPerMember ?? null, max_bonus_total: v.maxBonusTotal ?? null, class_type_count: v.classTypeIds.length, studio_count: v.locationIds.length } });
  return { id: rows[0].id };
}

/**
 * Ends a promotion. ONLY new enrolments stop (the enrolment step requires status 'active'); members
 * already enrolled keep the terms snapshotted when they booked and still earn their bonus. A
 * promotion that never started is recorded as canceled instead.
 */
export async function endPromotion(
  tx: Queryable, actor: StaffActor, i: { organizationId: string; promotionId: string; now?: Date },
): Promise<{ status: "ended" | "canceled" }> {
  if (!isUuid(i.promotionId)) throw new AdminError("not_found", "Promotion not found.");
  const now = i.now ?? new Date();
  const { rows } = await tx.query<{ status: string; starts_at: Date }>(
    "select status, starts_at from promotions where id = $1 and organization_id = $2 for update", [i.promotionId, i.organizationId]);
  const p = rows[0];
  if (!p) throw new AdminError("not_found", "Promotion not found.");
  if (p.status !== "active") throw new AdminError("not_active", "This promotion has already ended.");
  const status = p.starts_at > now ? "canceled" : "ended";
  await tx.query("update promotions set status = $3 where id = $1 and organization_id = $2", [i.promotionId, i.organizationId, status]);
  const enrolled = (await tx.query<{ n: number }>("select count(*)::int n from promotion_enrollments where promotion_id = $1", [i.promotionId])).rows[0].n;
  await audit(tx, { organizationId: i.organizationId, actor, action: "promotion.ended", entityType: "promotion", entityId: i.promotionId, metadata: { status, existing_enrollments: enrolled } });
  return { status };
}

export type PromotionPhase = "scheduled" | "running" | "window_closed" | "ended" | "canceled" | "draft";

export function promotionPhase(p: { status: string; startsAt: Date; endsAt: Date }, now: Date): PromotionPhase {
  if (p.status === "ended" || p.status === "canceled" || p.status === "draft") return p.status;
  if (now < p.startsAt) return "scheduled";
  if (now >= p.endsAt) return "window_closed";
  return "running";
}

export interface PromotionView {
  id: string; name: string; status: string; phase: PromotionPhase; startsAt: Date; endsAt: Date; endedAt: Date | null; multiplier: number; minAction: string;
  maxBonusPerMember: number | null; maxBonusTotal: number | null; terms: string; enrollments: number; enrolledMembers: number; bonusStampsIssued: number;
  studioIds: string[]; classTypeIds: string[];
}

export async function listPromotions(tx: Queryable, i: { organizationId: string; now: Date; limit?: number }): Promise<PromotionView[]> {
  const { rows } = await tx.query<{
    id: string; name: string; status: string; starts_at: Date; ends_at: Date; updated_at: Date; multiplier: number; min_action: string;
    per_member: number | null; total: number | null; terms: string; class_selector: { location_ids?: string[]; class_type_ids?: string[] };
    enrollments: number; members: number; bonus: number;
  }>(
    `select p.id, p.name, p.status, p.starts_at, p.ends_at, p.updated_at, p.multiplier, p.min_action,
            p.max_bonus_stamps_per_member as per_member, p.max_bonus_stamps_total as total, p.terms, p.class_selector,
            (select count(*)::int from promotion_enrollments pe where pe.promotion_id = p.id) as enrollments,
            (select count(distinct pe.member_id)::int from promotion_enrollments pe where pe.promotion_id = p.id) as members,
            (select coalesce(sum(l.stamps), 0)::int from loyalty_ledger l where l.promotion_id = p.id and l.entry_type = 'bonus') as bonus
       from promotions p where p.organization_id = $1 order by p.starts_at desc, p.id limit $2`, [i.organizationId, i.limit ?? 50]);
  return rows.map((r) => ({
    id: r.id, name: r.name, status: r.status, phase: promotionPhase({ status: r.status, startsAt: r.starts_at, endsAt: r.ends_at }, i.now),
    startsAt: r.starts_at, endsAt: r.ends_at, endedAt: r.status === "ended" || r.status === "canceled" ? r.updated_at : null,
    multiplier: r.multiplier, minAction: r.min_action, maxBonusPerMember: r.per_member, maxBonusTotal: r.total, terms: r.terms,
    enrollments: r.enrollments, enrolledMembers: r.members, bonusStampsIssued: r.bonus,
    studioIds: r.class_selector?.location_ids ?? [], classTypeIds: r.class_selector?.class_type_ids ?? [],
  }));
}

/** Studios and class types for selectors. Studio list is RLS-scoped when run through withActor. */
export async function listSelectorOptions(tx: Queryable, organizationId: string) {
  const [studios, classTypes] = await inOrder([
    () => tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [organizationId]),
    () => tx.query<{ id: string; name: string }>("select id, name from class_types where organization_id = $1 order by name", [organizationId]),
  ]);
  return { studios: studios.rows, classTypes: classTypes.rows };
}
