import type { Queryable, Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import {
  DEFAULT_BRANDING, DEFAULT_COST_CONFIG, DEFAULT_MESSAGING_CONFIG, DEFAULT_OCCUPANCY_CONFIG, DEFAULT_RETENTION_CONFIG, mergeConfig,
  type CostConfig, type MessagingConfig, type OccupancyConfig, type OrgBranding, type RetentionConfig,
} from "@/config/defaults";
import { hasPermission, type Permission, type Role } from "@/lib/auth/permissions";
import { z } from "zod";
import {
  brandingSchema, budgetExceptionSchema, budgetSchema, costsSchema, messagingSchema, occupancySchema, retentionSchema, sendingSchema,
} from "./schemas";

/**
 * Organization settings: validation, merged persistence, versioning and audit.
 *
 * Every write:
 *   1. checks the role's permission (and the database re-checks via row-level security, so a
 *      studio manager's UPDATE affects zero rows even if this check were bypassed),
 *   2. validates with the shared Zod schema,
 *   3. MERGES into the stored JSON (keys the form does not own, e.g. campaign priorities, survive),
 *   4. writes an audit record naming WHICH settings changed (never their values).
 */

export class SettingsError extends Error {
  constructor(public code: "forbidden" | "invalid" | "not_found" | "conflict", message: string, public issues: Record<string, string> = {}) {
    super(message);
  }
}

export interface SettingsPrincipal {
  orgId: string;
  userId: string;
  role: Role;
}

export function requirePermission(p: { role: Role }, permission: Permission): void {
  if (!hasPermission(p.role, permission)) throw new SettingsError("forbidden", `Your role is not permitted to do this (${permission} required).`);
}

/** Converts a Postgres row-level-security / privilege failure into a plain "forbidden". */
export async function rls<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if ((e as { code?: string }).code === "42501") throw new SettingsError("forbidden", "The database refused this change for your role.");
    throw e;
  }
}

function parse<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  const issues: Record<string, string> = {};
  for (const i of r.error.issues) {
    const k = i.path.join(".") || "_";
    if (!(k in issues)) issues[k] = i.message;
  }
  const first = r.error.issues[0];
  throw new SettingsError("invalid", first ? `${first.path.length ? `${first.path.join(" › ")}: ` : ""}${first.message}` : "Invalid input", issues);
}

const actorOf = (p: SettingsPrincipal) => ({ kind: "staff" as const, userId: p.userId });

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface OrgSettings {
  timezone: string;
  branding: OrgBranding;
  retention: RetentionConfig;
  occupancy: OccupancyConfig;
  messaging: MessagingConfig;
  costs: CostConfig;
  promotionalSendingEnabled: boolean;
  updatedAt: Date;
}

export async function loadSettings(q: Queryable, orgId: string): Promise<OrgSettings> {
  const { rows } = await q.query<{
    timezone: string; branding: unknown; retention_config: unknown; occupancy_config: unknown; messaging_config: unknown; cost_config: unknown;
    promotional_sending_enabled: boolean; updated_at: Date;
  }>(
    `select timezone, branding, retention_config, occupancy_config, messaging_config, cost_config, promotional_sending_enabled, updated_at
       from organization_settings where organization_id = $1`, [orgId]);
  const r = rows[0];
  if (!r) throw new SettingsError("not_found", "Organization settings not found");
  return {
    timezone: r.timezone,
    branding: mergeConfig(DEFAULT_BRANDING, r.branding),
    retention: mergeConfig(DEFAULT_RETENTION_CONFIG, r.retention_config),
    occupancy: mergeConfig(DEFAULT_OCCUPANCY_CONFIG, r.occupancy_config),
    messaging: mergeConfig(DEFAULT_MESSAGING_CONFIG, r.messaging_config),
    costs: mergeConfig(DEFAULT_COST_CONFIG, r.cost_config),
    promotionalSendingEnabled: r.promotional_sending_enabled,
    updatedAt: r.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Merged JSON writes
// ---------------------------------------------------------------------------

const stable = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => a.localeCompare(b))) : x));

/** Dotted names of the leaves that differ between two config objects. */
export function changedPaths(before: unknown, after: unknown, prefix = ""): string[] {
  const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap((k) => changedPaths(before[k], after[k], prefix ? `${prefix}.${k}` : k));
  }
  return stable(before) === stable(after) ? [] : [prefix];
}

type Section = "branding" | "retention" | "occupancy" | "messaging" | "costs";
interface SectionSpec {
  column: "branding" | "retention_config" | "occupancy_config" | "messaging_config" | "cost_config";
  defaults: object;
  schema: z.ZodType;
  /** Fields to merge over the stored JSON (input already validated by `schema`). */
  patch(parsed: unknown): Record<string, unknown>;
  /** Bumps a version counter inside the config when something changed. */
  versioned?: boolean;
}

const SPECS: Record<Section, SectionSpec> = {
  branding: {
    column: "branding", defaults: DEFAULT_BRANDING, schema: brandingSchema,
    patch: (raw) => {
      const p = raw as z.output<typeof brandingSchema>;
      return { ...p, ...(p.logoUrl === undefined ? {} : { logoUrl: p.logoUrl || null }), scheduleUrl: p.scheduleUrl || null, membershipUrl: p.membershipUrl || null, termsUrl: p.termsUrl || null };
    },
  },
  retention: { column: "retention_config", defaults: DEFAULT_RETENTION_CONFIG, schema: retentionSchema, patch: (raw) => ({ ...(raw as z.output<typeof retentionSchema>) }), versioned: true },
  occupancy: { column: "occupancy_config", defaults: DEFAULT_OCCUPANCY_CONFIG, schema: occupancySchema, patch: (raw) => ({ ...(raw as z.output<typeof occupancySchema>) }) },
  messaging: {
    column: "messaging_config", defaults: DEFAULT_MESSAGING_CONFIG, schema: messagingSchema,
    patch: (raw) => {
      const p = raw as z.output<typeof messagingSchema>;
      return { ...p, allowedLinkHosts: [...new Set(p.allowedLinkHosts)] }; // dedupe, keep order
    },
  },
  costs: { column: "cost_config", defaults: DEFAULT_COST_CONFIG, schema: costsSchema, patch: (raw) => ({ ...(raw as z.output<typeof costsSchema>) }) },
};

export interface SectionResult {
  changed: boolean;
  changedPaths: string[];
  /** Present for retention: the configuration version now in force. */
  version?: number;
}

/**
 * Validates and merges one settings section. Returns `changed: false` (and writes nothing, bumps
 * nothing, audits nothing) when the submitted values equal the stored ones.
 */
export async function updateSettingsSection(db: Database, p: SettingsPrincipal, section: Section, raw: unknown): Promise<SectionResult> {
  requirePermission(p, "settings.manage");
  const spec = SPECS[section];
  const parsed = parse(spec.schema, raw);
  return rls(() => withActor(db, actorOf(p), async (tx) => {
    const cur = await tx.query<Record<string, unknown>>(
      `select ${spec.column} as cfg from organization_settings where organization_id = $1 for update`, [p.orgId]);
    if (!cur.rows[0]) throw new SettingsError("forbidden", "Settings could not be opened for your role.");
    const stored = (cur.rows[0].cfg ?? {}) as Record<string, unknown>;
    const before = mergeConfig(spec.defaults, stored);
    const merged = mergeConfig(before, spec.patch(parsed));
    const paths = changedPaths(before, merged);
    if (paths.length === 0) return { changed: false, changedPaths: [], version: spec.versioned ? (before as { version?: number }).version : undefined };

    const nextVersion = spec.versioned ? Number((before as { version?: number }).version ?? 1) + 1 : undefined;
    // Write over the STORED json (not the defaults-expanded copy) so untouched defaults stay un-pinned.
    const write = mergeConfig(stored, { ...spec.patch(parsed), ...(nextVersion ? { version: nextVersion } : {}) });
    const res = await tx.query(`update organization_settings set ${spec.column} = $2::jsonb where organization_id = $1`, [p.orgId, JSON.stringify(write)]);
    if (res.rowCount !== 1) throw new SettingsError("forbidden", "The database refused this change for your role.");
    await audit(tx, {
      organizationId: p.orgId, actor: actorOf(p), action: `settings.${section}_updated`, entityType: "organization_settings", entityId: p.orgId,
      metadata: { changed: paths, ...(nextVersion ? { version: nextVersion } : {}) },
    });
    return { changed: true, changedPaths: paths, version: nextVersion };
  }));
}

// ---------------------------------------------------------------------------
// Promotional sending switch (owner only)
// ---------------------------------------------------------------------------

/**
 * `promotional_sending_enabled` is the organization's explicit go-live consent for LIVE providers.
 * It is OWNER-only (org.manage). In this build only mock providers exist, so the flag changes no
 * real behaviour yet; the UI says so.
 */
export async function setPromotionalSending(db: Database, p: SettingsPrincipal, raw: unknown): Promise<{ changed: boolean; enabled: boolean }> {
  requirePermission(p, "org.manage");
  const { enabled } = parse(sendingSchema, raw);
  return rls(() => withActor(db, actorOf(p), async (tx) => {
    const cur = await tx.query<{ promotional_sending_enabled: boolean }>(
      "select promotional_sending_enabled from organization_settings where organization_id = $1 for update", [p.orgId]);
    if (!cur.rows[0]) throw new SettingsError("forbidden", "Settings could not be opened for your role.");
    if (cur.rows[0].promotional_sending_enabled === enabled) return { changed: false, enabled };
    const res = await tx.query("update organization_settings set promotional_sending_enabled = $2 where organization_id = $1", [p.orgId, enabled]);
    if (res.rowCount !== 1) throw new SettingsError("forbidden", "The database refused this change for your role.");
    await audit(tx, {
      organizationId: p.orgId, actor: actorOf(p), action: "settings.promotional_sending_changed", entityType: "organization_settings", entityId: p.orgId,
      metadata: { from: cur.rows[0].promotional_sending_enabled, to: enabled },
    });
    return { changed: true, enabled };
  }));
}

// ---------------------------------------------------------------------------
// Monthly campaign budget
// ---------------------------------------------------------------------------

/** Budgets are keyed by the UTC first-of-month, matching budgetStatus() in the campaigns module. */
export const budgetMonth = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);

export interface BudgetRow {
  month: string;
  budgetCents: number | null;
  exceptionCents: number;
  exceptionApprovedBy: { id: string; name: string } | null;
}

export async function loadBudgetRow(q: Queryable, orgId: string, now: Date): Promise<BudgetRow> {
  const { rows } = await q.query<{ budget_cents: number; exception_cents: number; exception_approved_by: string | null; approver: string | null }>(
    `select b.budget_cents, b.exception_cents, b.exception_approved_by, u.full_name as approver
       from campaign_budgets b left join staff_users u on u.id = b.exception_approved_by
      where b.organization_id = $1 and b.month = $2`, [orgId, budgetMonth(now)]);
  const r = rows[0];
  return {
    month: budgetMonth(now),
    budgetCents: r ? r.budget_cents : null,
    exceptionCents: r?.exception_cents ?? 0,
    exceptionApprovedBy: r?.exception_approved_by ? { id: r.exception_approved_by, name: r.approver ?? "Unknown" } : null,
  };
}

export async function setMonthlyBudget(db: Database, p: SettingsPrincipal, raw: unknown, now = new Date()): Promise<{ month: string; budgetCents: number }> {
  requirePermission(p, "settings.manage");
  const { budgetCents } = parse(budgetSchema, raw);
  const month = budgetMonth(now);
  return rls(() => withActor(db, actorOf(p), async (tx) => {
    const prev = await tx.query<{ budget_cents: number }>("select budget_cents from campaign_budgets where organization_id = $1 and month = $2", [p.orgId, month]);
    const res = await tx.query(
      `insert into campaign_budgets (organization_id, month, budget_cents) values ($1,$2,$3)
       on conflict (organization_id, month) do update set budget_cents = excluded.budget_cents`, [p.orgId, month, budgetCents]);
    if (res.rowCount !== 1) throw new SettingsError("forbidden", "The database refused this change for your role.");
    await audit(tx, {
      organizationId: p.orgId, actor: actorOf(p), action: "settings.budget_updated", entityType: "campaign_budget", entityId: month,
      metadata: { month, from_cents: prev.rows[0]?.budget_cents ?? null, to_cents: budgetCents },
    });
    return { month, budgetCents };
  }));
}

/**
 * An administrator-approved allowance on top of the monthly budget. It is an APPROVAL, so it needs
 * campaigns.approve (owner / administrator) and records WHO approved it on the budget row.
 */
export async function setBudgetException(db: Database, p: SettingsPrincipal, raw: unknown, now = new Date()): Promise<{ month: string; exceptionCents: number }> {
  requirePermission(p, "campaigns.approve");
  const { exceptionCents } = parse(budgetExceptionSchema, raw);
  const month = budgetMonth(now);
  return rls(() => withActor(db, actorOf(p), async (tx) => {
    const prev = await tx.query<{ exception_cents: number }>("select exception_cents from campaign_budgets where organization_id = $1 and month = $2 for update", [p.orgId, month]);
    if (!prev.rows[0]) throw new SettingsError("conflict", "Set this month's campaign budget before approving an exception to it.");
    const res = await tx.query(
      `update campaign_budgets set exception_cents = $3, exception_approved_by = $4 where organization_id = $1 and month = $2`,
      [p.orgId, month, exceptionCents, exceptionCents > 0 ? p.userId : null]);
    if (res.rowCount !== 1) throw new SettingsError("forbidden", "The database refused this change for your role.");
    await audit(tx, {
      organizationId: p.orgId, actor: actorOf(p), action: "settings.budget_exception_set", entityType: "campaign_budget", entityId: month,
      metadata: { month, from_cents: prev.rows[0].exception_cents, to_cents: exceptionCents },
    });
    return { month, exceptionCents };
  }));
}
