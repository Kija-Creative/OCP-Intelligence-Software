import { z } from "zod";
import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";

/**
 * Adds (or updates) a staff member of an existing organization. The person must already exist in Supabase Auth
 * (invite them in the Supabase dashboard first); this links that login to the organization with a role and, for
 * studio-scoped roles, the studios they may use. The owner is created by `organizations/bootstrap`.
 */
export const STAFF_ROLES = ["org_admin", "studio_manager", "front_desk", "analyst"] as const;
const STUDIO_SCOPED = new Set<string>(["studio_manager", "front_desk"]);

export const addStaffSchema = z.object({
  organizationSlug: z.string().min(2),
  userId: z.string().uuid("the Supabase Auth user id (a UUID)"),
  email: z.string().email(),
  fullName: z.string().min(1).max(120),
  role: z.enum(STAFF_ROLES),
  /** Studios this person may use. Required for studio_manager and front_desk; ignored (all studios) for the others. */
  studioSlugs: z.array(z.string().min(1)).default([]),
});
export type AddStaffInput = z.input<typeof addStaffSchema>;

export async function addStaffMember(db: Database, raw: AddStaffInput): Promise<{ membershipId: string; studios: string[] }> {
  const i = addStaffSchema.parse(raw);
  return db.transaction(async (tx) => {
    const org = await tx.query<{ id: string }>("select id from organizations where slug = $1", [i.organizationSlug]);
    if (!org.rows[0]) throw new Error(`No organization with slug "${i.organizationSlug}"`);
    const orgId = org.rows[0].id;

    let locationIds: string[] = [];
    if (STUDIO_SCOPED.has(i.role)) {
      if (i.studioSlugs.length === 0) throw new Error(`A ${i.role} must be assigned at least one studio (studio slugs: --studios a,b)`);
      // Studios may be given by slug or by name (case-insensitive), whichever the person has to hand.
      const wanted = i.studioSlugs.map((s) => s.trim().toLowerCase());
      const locs = await tx.query<{ id: string; slug: string; name: string }>(
        "select id, slug, name from locations where organization_id = $1 and (lower(slug) = any($2::text[]) or lower(name) = any($2::text[]))", [orgId, wanted]);
      const missing = i.studioSlugs.filter((s) => !locs.rows.some((l) => l.slug.toLowerCase() === s.trim().toLowerCase() || l.name.toLowerCase() === s.trim().toLowerCase()));
      if (missing.length) throw new Error(`Unknown studio slug(s): ${missing.join(", ")}`);
      locationIds = locs.rows.map((l) => l.id);
    }

    await tx.query(
      "insert into staff_users (id, email, full_name) values ($1,$2,$3) on conflict (id) do update set email = excluded.email, full_name = excluded.full_name", [i.userId, i.email, i.fullName]);
    const m = await tx.query<{ id: string }>(
      `insert into organization_memberships (organization_id, user_id, role, location_ids) values ($1,$2,$3,$4::uuid[])
       on conflict (organization_id, user_id) do update set role = excluded.role, location_ids = excluded.location_ids, is_active = true returning id`,
      [orgId, i.userId, i.role, locationIds]);
    await audit(tx, { organizationId: orgId, actor: SYSTEM, action: "staff.added", entityType: "staff_user", entityId: i.userId, metadata: { role: i.role, studios: locationIds.length } });
    return { membershipId: m.rows[0].id, studios: i.studioSlugs };
  });
}
