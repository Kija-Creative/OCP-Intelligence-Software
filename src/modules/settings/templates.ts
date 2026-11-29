import type { Database, Queryable } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { mergeConfig, DEFAULT_BRANDING, DEFAULT_MESSAGING_CONFIG } from "@/config/defaults";
import type { Channel } from "@/modules/notifications/policy";
import {
  appendFooter, DEFAULT_TEMPLATES, renderTemplate, TEMPLATE_VARIABLES, TemplateRenderError, templateVariables, validateTemplate, type TemplateVariable,
} from "@/modules/notifications/templates";
import { requirePermission, rls, SettingsError, type SettingsPrincipal } from "./service";
import { templateVersionSchema } from "./schemas";

/**
 * Message templates are VERSIONED: saving never edits a row, it inserts version+1 and keeps the
 * old rows. The sender uses the latest ACTIVE version of (key, channel); if none is active it
 * falls back to the built-in default text (src/modules/notifications/templates.ts).
 */

/** Variables the campaign sender fills in today. Anything else would suppress every message. */
export const CAMPAIGN_SUPPLIED_VARIABLES: readonly TemplateVariable[] = [
  "first_name", "business_name", "booking_link", "studio_name", "class_name", "instructor_name", "class_time", "class_day", "spots_left", "bonus_text",
];

/** Clearly fictional values. The booking link uses the reserved ".invalid" domain so it can never resolve. */
export const SAMPLE_TEMPLATE_VALUES: Record<TemplateVariable, string> = {
  first_name: "Sample",
  instructor_name: "Sample Instructor",
  class_name: "Sample Reformer Class",
  studio_name: "Sample Studio",
  class_time: "6:00 PM",
  class_day: "Thursday",
  booking_link: "https://sample.invalid/book",
  spots_left: "4",
  bonus_text: "2x loyalty stamps",
  reward_name: "Sample reward",
  stamps_to_next_reward: "3",
  business_name: "Sample Business",
};

export interface TemplateVersionRow {
  /** null for the built-in default that exists only in code. */
  id: string | null;
  key: string;
  channel: "email" | "sms" | "wallet" | "in_app";
  kind: "promotional" | "transactional";
  version: number;
  name: string;
  subject: string | null;
  body: string;
  isActive: boolean;
  createdAt: Date | null;
  builtin: boolean;
}

export interface TemplateGroup {
  key: string;
  channel: TemplateVersionRow["channel"];
  kind: TemplateVersionRow["kind"];
  name: string;
  /** Newest first. Contains only stored versions (never the built-in). */
  versions: TemplateVersionRow[];
  /** What the sender would use right now. */
  effective: TemplateVersionRow;
}

interface DbTemplate {
  id: string; key: string; channel: TemplateVersionRow["channel"]; kind: TemplateVersionRow["kind"]; version: number; name: string;
  subject: string | null; body: string; is_active: boolean; created_at: Date;
}

export async function listTemplateGroups(q: Queryable, orgId: string): Promise<TemplateGroup[]> {
  const { rows } = await q.query<DbTemplate>(
    "select id, key, channel, kind, version, name, subject, body, is_active, created_at from notification_templates where organization_id = $1 order by key, channel, version desc", [orgId]);
  const groups = new Map<string, TemplateGroup>();
  const ident = (k: string, c: string) => `${k}:${c}`;
  const toRow = (r: DbTemplate): TemplateVersionRow => ({ id: r.id, key: r.key, channel: r.channel, kind: r.kind, version: r.version, name: r.name, subject: r.subject, body: r.body, isActive: r.is_active, createdAt: r.created_at, builtin: false });

  for (const d of DEFAULT_TEMPLATES) {
    const builtin: TemplateVersionRow = { id: null, key: d.key, channel: d.channel, kind: d.kind, version: 0, name: d.name, subject: d.subject ?? null, body: d.body, isActive: true, createdAt: null, builtin: true };
    groups.set(ident(d.key, d.channel), { key: d.key, channel: d.channel, kind: d.kind, name: d.name, versions: [], effective: builtin });
  }
  for (const r of rows) {
    const g = groups.get(ident(r.key, r.channel)) ?? { key: r.key, channel: r.channel, kind: r.kind, name: r.name, versions: [], effective: toRow(r) };
    g.versions.push(toRow(r));
    groups.set(ident(r.key, r.channel), g);
  }
  for (const g of groups.values()) {
    const latestActive = g.versions.find((v) => v.isActive); // versions are newest first
    if (latestActive) { g.effective = latestActive; g.name = latestActive.name; g.kind = latestActive.kind; }
  }
  return [...groups.values()].sort((a, b) => a.key.localeCompare(b.key) || a.channel.localeCompare(b.channel));
}

export type TemplateCheck = { ok: true; warnings: string[] } | { ok: false; errors: string[] };

/** Everything that must be true before a version may be saved. Pure. */
export function checkTemplate(input: { channel: "email" | "sms"; subject?: string | null; body: string; kind?: "promotional" | "transactional" }): TemplateCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const body = input.body.trim();
  const subject = (input.subject ?? "").trim();
  if (input.channel === "sms" && subject) errors.push("SMS messages have no subject line.");
  if (input.channel === "email" && !subject) errors.push("Email templates need a subject line.");
  if (input.channel === "sms" && body.length > 480) errors.push("SMS messages are limited to 480 characters before the compliance footer.");

  const v = validateTemplate(body, subject || null);
  if (!v.ok) errors.push(`Unknown variable${v.unknown.length > 1 ? "s" : ""}: ${v.unknown.map((u) => `{{${u}}}`).join(", ")}. Allowed: ${TEMPLATE_VARIABLES.map((t) => `{{${t}}}`).join(" ")}`);
  else {
    const unsupplied = [...templateVariables(body), ...(subject ? templateVariables(subject) : [])].filter((n) => !(CAMPAIGN_SUPPLIED_VARIABLES as readonly string[]).includes(n));
    if (unsupplied.length)
      errors.push(`${unsupplied.map((u) => `{{${u}}}`).join(", ")} ${unsupplied.length > 1 ? "are" : "is"} not supplied to campaign messages yet, so every message using ${unsupplied.length > 1 ? "them" : "it"} would be suppressed.`);
  }
  if (!templateVariables(body).includes("booking_link")) warnings.push("This message has no {{booking_link}}, so recipients would have nothing to click.");
  if (/unsubscribe|reply stop|opt[- ]?out/i.test(body)) warnings.push("The unsubscribe / STOP wording is added automatically. Writing your own as well may look duplicated.");
  return errors.length ? { ok: false, errors } : { ok: true, warnings };
}

export async function createTemplateVersion(db: Database, p: SettingsPrincipal, raw: unknown): Promise<{ id: string; key: string; channel: string; version: number; warnings: string[] }> {
  requirePermission(p, "settings.manage");
  const parsed = templateVersionSchema.safeParse(raw);
  if (!parsed.success) throw new SettingsError("invalid", parsed.error.issues[0]?.message ?? "Invalid template");
  const t = parsed.data;

  const known = DEFAULT_TEMPLATES.find((d) => d.key === t.key && d.channel === t.channel);
  return rls(() => withActor(db, { kind: "staff", userId: p.userId }, async (tx) => {
    const latest = await tx.query<{ version: number; kind: "promotional" | "transactional"; name: string }>(
      "select version, kind, name from notification_templates where organization_id = $1 and key = $2 and channel = $3 order by version desc limit 1", [p.orgId, t.key, t.channel]);
    if (!latest.rows[0] && !known) throw new SettingsError("not_found", "Unknown template. New versions can only be added to an existing template.");
    const kind = latest.rows[0]?.kind ?? known!.kind;
    const name = latest.rows[0]?.name ?? known!.name;

    const check = checkTemplate({ channel: t.channel, subject: t.subject, body: t.body, kind });
    if (!check.ok) throw new SettingsError("invalid", check.errors.join(" "));

    const next = (latest.rows[0]?.version ?? 0) + 1;
    let id: string;
    try {
      const ins = await tx.query<{ id: string }>(
        `insert into notification_templates (organization_id, key, channel, kind, version, name, subject, body, is_active)
         values ($1,$2,$3,$4,$5,$6,$7,$8,true) returning id`,
        [p.orgId, t.key, t.channel, kind, next, name, t.channel === "email" ? t.subject!.trim() : null, t.body.trim()]);
      id = ins.rows[0].id;
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new SettingsError("conflict", "Another version was saved at the same moment. Reload and try again.");
      throw e;
    }
    await audit(tx, {
      organizationId: p.orgId, actor: { kind: "staff", userId: p.userId }, action: "template.version_created", entityType: "notification_template", entityId: id,
      metadata: { key: t.key, channel: t.channel, version: next, kind },
    });
    return { id, key: t.key, channel: t.channel, version: next, warnings: check.warnings };
  }));
}

export async function setTemplateActive(db: Database, p: SettingsPrincipal, input: { id: string; active: boolean }): Promise<{ changed: boolean }> {
  requirePermission(p, "settings.manage");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.id)) throw new SettingsError("invalid", "Invalid template id");
  return rls(() => withActor(db, { kind: "staff", userId: p.userId }, async (tx) => {
    const cur = await tx.query<{ key: string; channel: string; version: number; is_active: boolean }>(
      "select key, channel, version, is_active from notification_templates where id = $1 and organization_id = $2 for update", [input.id, p.orgId]);
    if (!cur.rows[0]) throw new SettingsError("not_found", "Template version not found");
    if (cur.rows[0].is_active === input.active) return { changed: false };
    const res = await tx.query("update notification_templates set is_active = $3 where id = $1 and organization_id = $2", [input.id, p.orgId, input.active]);
    if (res.rowCount !== 1) throw new SettingsError("forbidden", "The database refused this change for your role.");
    await audit(tx, {
      organizationId: p.orgId, actor: { kind: "staff", userId: p.userId }, action: input.active ? "template.activated" : "template.deactivated",
      entityType: "notification_template", entityId: input.id, metadata: { key: cur.rows[0].key, channel: cur.rows[0].channel, version: cur.rows[0].version },
    });
    return { changed: true };
  }));
}

export interface TemplatePreview {
  ok: boolean;
  subject?: string;
  body?: string;
  characters?: number;
  /** Rough SMS segment count (160 / 153 characters), for cost awareness only. */
  smsSegments?: number;
  problems: string[];
}

/** The effective footer inputs for an organization (business identity, address, support email). */
export async function loadFooterInputs(q: Queryable, orgId: string) {
  const { rows } = await q.query<{ messaging_config: unknown; branding: unknown }>("select messaging_config, branding from organization_settings where organization_id = $1", [orgId]);
  const msg = mergeConfig(DEFAULT_MESSAGING_CONFIG, rows[0]?.messaging_config);
  const branding = mergeConfig(DEFAULT_BRANDING, rows[0]?.branding);
  return {
    businessName: branding.name,
    mailingAddress: msg.business.mailingAddress,
    supportEmail: branding.supportEmail || msg.business.supportEmail,
    addressIsPlaceholder: /^demo address/i.test(msg.business.mailingAddress),
  };
}

/** Renders a template with SAMPLE values (plus any overrides) and appends the real compliance footer. */
export function renderPreview(
  channel: Channel,
  tpl: { subject?: string | null; body: string },
  footer: { businessName: string; mailingAddress: string; supportEmail: string },
  overrides: Partial<Record<TemplateVariable, string>> = {},
): TemplatePreview {
  const vars: Partial<Record<TemplateVariable, string>> = { ...SAMPLE_TEMPLATE_VALUES, business_name: footer.businessName, ...overrides };
  try {
    const subject = tpl.subject ? renderTemplate(tpl.subject, vars) : undefined;
    const body = appendFooter(channel, renderTemplate(tpl.body, vars), { ...footer, unsubscribeUrl: "https://sample.invalid/u/SAMPLE-TOKEN" });
    return { ok: true, subject, body, characters: body.length, smsSegments: channel === "sms" ? (body.length <= 160 ? 1 : Math.ceil(body.length / 153)) : undefined, problems: [] };
  } catch (e) {
    if (e instanceof TemplateRenderError) return { ok: false, problems: [e.message] };
    throw e;
  }
}
