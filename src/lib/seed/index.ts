import type { Database } from "@/lib/database/types";
import { createRng } from "@/lib/random";
import { processPendingAttendance, redeemReward } from "@/modules/loyalty/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { snapshotOccupancy } from "@/modules/occupancy/service";
import { evaluateFreedSpots, evaluateQuietClasses, evaluateWinBack } from "@/modules/campaigns/service";
import { seedDemoData, type SeedOptions, type SeedResult } from "./demo-data";

export interface DemoSeedResult extends SeedResult {
  loyalty: { stampsAwarded: number; rewardsIssued: number; rewardsRedeemed: number };
}

/**
 * Seeds the synthetic dataset, then runs the REAL loyalty engine over the generated
 * attendance (no hand-written stamps), and redeems a share of rewards through the real
 * redemption path. Dashboards therefore reflect engine behaviour, not seed shortcuts.
 */
export async function seedDemoDataset(db: Database, opts: SeedOptions): Promise<DemoSeedResult> {
  const seeded = await seedDemoData(db, opts);
  const orgId = seeded.organizationId;

  let awarded = 0;
  let issued = 0;
  for (;;) {
    const batch = await processPendingAttendance(db, { organizationId: orgId, limit: 1000, now: opts.now });
    awarded += batch.awarded;
    issued += batch.rewardsIssued;
    if (batch.scanned === 0) break;
  }

  // Redeem roughly 40% of available rewards as the owner (all studios), via the real path.
  const rng = createRng((opts.seed ?? 20260101) + 7);
  const available = await db.query<{ redemption_code: string }>(
    "select redemption_code from issued_rewards where organization_id = $1 and status = 'available' order by issued_at, id", [orgId]);
  let redeemed = 0;
  for (const r of available.rows) {
    if (!rng.chance(0.4)) continue;
    const out = await redeemReward(db, { kind: "staff", userId: seeded.staff.owner.userId }, {
      organizationId: orgId, locationId: seeded.locationIds[0], code: r.redemption_code, now: opts.now,
    });
    if (out.ok) redeemed++;
  }
  // Fresh planner statistics after the bulk load: without this, the first RLS-filtered analytics queries chose bad plans
  // (one went from 12.6 s to 0.4 s after ANALYZE).
  await db.query("analyze");

  // Derived intelligence, produced by the real engines (never hand-written).
  await evaluateMemberRisk(db, { organizationId: orgId, now: opts.now });
  await snapshotOccupancy(db, { organizationId: orgId, now: opts.now });
  // The scheduler's quiet-class job: drafts campaigns (pending approval, nothing sent) for under-booked classes ahead.
  await evaluateQuietClasses(db, { organizationId: orgId, now: opts.now });
  await evaluateWinBack(db, { organizationId: orgId, now: opts.now });
  await evaluateFreedSpots(db, { organizationId: orgId, now: opts.now });

  return { ...seeded, loyalty: { stampsAwarded: awarded, rewardsIssued: issued, rewardsRedeemed: redeemed } };
}
