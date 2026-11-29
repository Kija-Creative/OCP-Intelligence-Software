import { z } from "zod";
import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";
import {
  DEFAULT_BRANDING, DEFAULT_COST_CONFIG, DEFAULT_MESSAGING_CONFIG, DEFAULT_OCCUPANCY_CONFIG, DEFAULT_RETENTION_CONFIG,
} from "@/config/defaults";
import { DEFAULT_TEMPLATES } from "@/modules/notifications/templates";

/**
 * Creates a NEW tenant (organization) with safe defaults: this is how production gets its first
 * organization (the demo seed must never run there) and how Kija Creative adds future customers.
 *
 * Everything starts conservative and inert:
 *   - promotional sending OFF, only mock integration connections, no studio data, no members
 *   - a loyalty program is created as DRAFT (an administrator reviews rewards/terms, then activates it)
 *   - the owner must already exist as a Supabase Auth user (invited from the Supabase dashboard);
 *     we link them, we never create credentials here.
 */
export const bootstrapSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "lowercase letters, numbers and hyphens"),
  name: z.string().min(2).max(120),
  timezone: z.string().default("America/Chicago").refine((tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } }, "unknown IANA time zone"),
  ownerUserId: z.string().uuid(),
  ownerEmail: z.string().email(),
  ownerName: z.string().min(1).max(120),
  supportEmail: z.string().email().optional(),
  shortName: z.string().min(1).max(12).optional(),
});
export type BootstrapInput = z.input<typeof bootstrapSchema>;

export async function bootstrapOrganization(db: Database, raw: BootstrapInput): Promise<{ organizationId: string; programId: string }> {
  const i = bootstrapSchema.parse(raw);
  return db.transaction(async (tx) => {
    const dup = await tx.query("select 1 from organizations where slug = $1", [i.slug]);
    if (dup.rowCount) throw new Error(`An organization with slug "${i.slug}" already exists`);

    const org = await tx.query<{ id: string }>("insert into organizations (slug, name, is_demo) values ($1,$2,false) returning id", [i.slug, i.name]);
    const orgId = org.rows[0].id;
    const branding = { ...DEFAULT_BRANDING, logoUrl: undefined, name: i.name, shortName: i.shortName ?? i.name.slice(0, 3).toUpperCase(), supportEmail: i.supportEmail ?? i.ownerEmail };
    const messaging = { ...DEFAULT_MESSAGING_CONFIG, business: { name: i.name, supportEmail: i.supportEmail ?? i.ownerEmail, mailingAddress: "Set the registered business address in Settings before sending any message" } };
    await tx.query(
      `insert into organization_settings (organization_id, timezone, branding, retention_config, occupancy_config, messaging_config, cost_config, promotional_sending_enabled)
       values ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb,false)`,
      [orgId, i.timezone, JSON.stringify(branding), JSON.stringify(DEFAULT_RETENTION_CONFIG), JSON.stringify(DEFAULT_OCCUPANCY_CONFIG), JSON.stringify(messaging), JSON.stringify(DEFAULT_COST_CONFIG)]);

    // The owner already exists in auth.users (Supabase). staff_users mirrors it.
    await tx.query("insert into staff_users (id, email, full_name) values ($1,$2,$3) on conflict (id) do update set email = excluded.email, full_name = excluded.full_name", [i.ownerUserId, i.ownerEmail, i.ownerName]);
    await tx.query("insert into organization_memberships (organization_id, user_id, role) values ($1,$2,'owner')", [orgId, i.ownerUserId]);

    const program = await tx.query<{ id: string }>(
      `insert into loyalty_programs (organization_id, name, status, cycle_length, terms) values ($1,'Stamp Card','draft',10,$2) returning id`,
      [orgId, "Draft terms: set the published program terms before activating."]);
    const programId = program.rows[0].id;
    await tx.query(
      `insert into reward_rules (organization_id, program_id, name, description, reward_type, milestone_stamps, fulfillment_cost_cents, retail_value_cents, expiration_days, requires_staff_fulfillment)
       values ($1,$2,'Reward at 5 stamps','Configure the reward and its actual cost.','custom',5,0,0,90,false),
              ($1,$2,'Reward at 10 stamps','Configure the reward and its actual cost.','custom',10,0,0,120,true)`, [orgId, programId]);
    for (const t of DEFAULT_TEMPLATES)
      await tx.query("insert into notification_templates (organization_id, key, channel, kind, version, name, subject, body) values ($1,$2,$3,$4,1,$5,$6,$7)", [orgId, t.key, t.channel, t.kind, t.name, t.subject ?? null, t.body]);
    for (const provider of ["arketa", "csv", "resend", "twilio", "apple_wallet", "google_wallet"])
      await tx.query("insert into integration_connections (organization_id, provider, mode, status) values ($1,$2,'mock','disabled')", [orgId, provider]);

    await audit(tx, { organizationId: orgId, actor: SYSTEM, action: "organization.bootstrapped", entityType: "organization", entityId: orgId, metadata: { slug: i.slug } });
    return { organizationId: orgId, programId };
  });
}
