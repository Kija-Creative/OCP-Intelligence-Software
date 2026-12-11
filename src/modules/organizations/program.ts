import { z } from "zod";
import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";

/**
 * Takes the DRAFT loyalty program that `bootstrapOrganization` creates live. A draft cannot be edited in the dashboard and
 * members cannot enroll into it, so going live is one deliberate step that names the rewards and publishes the terms
 * (nothing goes live with the placeholder wording). After activation everything can be edited in Loyalty → Program settings.
 */
const reward = z.object({
  milestone: z.number().int().positive(),
  name: z.string().trim().min(3).max(80),
  /** What it really costs the studio to give (cents); used by the budget and reward-cost reports. 0 is allowed if unknown. */
  costCents: z.number().int().min(0).max(1_000_000).default(0),
  retailCents: z.number().int().min(0).max(1_000_000).default(0),
  /** True for class or session credits that staff must grant in the booking system and then mark done. */
  requiresStaff: z.boolean().default(false),
});

export const activateProgramSchema = z.object({
  organizationSlug: z.string().min(2),
  terms: z.string().trim().min(40, "Write the program terms members will see (at least a couple of sentences)").max(4000),
  rewards: z.array(reward).min(1).max(10),
});
export type ActivateProgramInput = z.input<typeof activateProgramSchema>;

export async function activateProgram(db: Database, raw: ActivateProgramInput): Promise<{ programId: string; rewards: number }> {
  const i = activateProgramSchema.parse(raw);
  if (/^draft terms/i.test(i.terms)) throw new Error("The terms still contain the draft placeholder");
  return db.transaction(async (tx) => {
    const org = await tx.query<{ id: string }>("select id from organizations where slug = $1", [i.organizationSlug]);
    if (!org.rows[0]) throw new Error(`No organization with slug "${i.organizationSlug}"`);
    const orgId = org.rows[0].id;
    if ((await tx.query("select 1 from loyalty_programs where organization_id = $1 and status = 'active'", [orgId])).rowCount > 0)
      throw new Error("The program is already active. Edit it in the dashboard under Loyalty → Program settings.");
    const draft = await tx.query<{ id: string; cycle_length: number }>("select id, cycle_length from loyalty_programs where organization_id = $1 and status = 'draft' order by created_at desc limit 1", [orgId]);
    if (!draft.rows[0]) throw new Error("There is no draft program to activate");
    const { id: programId, cycle_length: cycle } = draft.rows[0];
    for (const r of i.rewards)
      if (r.milestone > cycle) throw new Error(`Reward at ${r.milestone} stamps is beyond the card length (${cycle})`);

    // Replace the placeholder rules with the real ones.
    await tx.query("delete from reward_rules where program_id = $1", [programId]);
    for (const r of i.rewards)
      await tx.query(
        `insert into reward_rules (organization_id, program_id, name, description, reward_type, milestone_stamps, fulfillment_cost_cents, retail_value_cents, expiration_days, requires_staff_fulfillment)
         values ($1,$2,$3,$4,'custom',$5,$6,$7,90,$8)`, [orgId, programId, r.name, r.name, r.milestone, r.costCents, r.retailCents, r.requiresStaff]);
    await tx.query("update loyalty_programs set status = 'active', terms = $2 where id = $1", [programId, i.terms]);
    await audit(tx, { organizationId: orgId, actor: SYSTEM, action: "program.activated", entityType: "loyalty_program", entityId: programId, metadata: { rewards: i.rewards.length } });
    return { programId, rewards: i.rewards.length };
  });
}
