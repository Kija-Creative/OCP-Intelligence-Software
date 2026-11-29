import { SYSTEM } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { findLedgerDrift, enrollReservationInPromotions, processPendingAttendance } from "@/modules/loyalty/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { evaluateQuietClasses, processCampaignQueue, recoverStuckNotifications } from "@/modules/campaigns/service";
import { reconcileCampaignAttribution } from "@/modules/attribution/service";
import { snapshotOccupancy } from "@/modules/occupancy/service";
import type { JobHandler, JobType } from "./queue";

const orgOf = (job: { organization_id: string | null }) => {
  if (!job.organization_id) throw new Error("This job requires an organization");
  return job.organization_id;
};

/** Visible, non-success result for capabilities that do not exist yet: never a silent no-op. */
const notImplemented = (what: string): JobHandler => async () => ({ skipped: true, reason: `${what} is not implemented in this build` });

export const JOB_HANDLERS: Record<JobType, JobHandler> = {
  async reconcile_loyalty({ db, job, now }) {
    const org = orgOf(job);
    // 1. record the promotion terms that applied to recent bookings
    const recent = await db.query<{ id: string }>(
      `select r.id from reservations r join classes c on c.id = r.class_id
        where r.organization_id = $1 and r.status = 'confirmed' and c.status = 'scheduled' and c.starts_at > $2
          and exists (select 1 from promotions p where p.organization_id = r.organization_id and p.status = 'active')
        limit 2000`, [org, now.toISOString()]);
    let promoEnrollments = 0;
    for (const r of recent.rows) promoEnrollments += (await db.transaction((tx) => enrollReservationInPromotions(tx, { organizationId: org, reservationId: r.id, now }))) ;
    // 2. award stamps for verified attendance not yet evaluated (bounded per run)
    const stamps = await processPendingAttendance(db, { organizationId: org, limit: 1000, now });
    // 3. integrity check: cached balances must equal the append-only ledger
    const drift = await findLedgerDrift(db, org);
    if (drift.length) throw new Error(`Loyalty ledger drift detected on ${drift.length} account(s)`);
    return { promoEnrollments, ...stamps };
  },

  async evaluate_member_risk({ db, job, now }) {
    return evaluateMemberRisk(db, { organizationId: orgOf(job), now });
  },

  async evaluate_quiet_classes({ db, job, now }) {
    return evaluateQuietClasses(db, { organizationId: orgOf(job), now });
  },

  async process_campaign_queue({ db, job, now }) {
    const org = orgOf(job);
    const recovered = await recoverStuckNotifications(db, org, now);
    return { recovered, ...(await processCampaignQueue(db, { organizationId: org, now, limit: 200 })) };
  },

  async reconcile_campaign_attribution({ db, job, now }) {
    return reconcileCampaignAttribution(db, { organizationId: orgOf(job), now });
  },

  async expire_rewards({ db, job, now }) {
    const org = orgOf(job);
    const res = await db.query("update issued_rewards set status = 'expired' where organization_id = $1 and status = 'available' and expires_at is not null and expires_at <= $2", [org, now.toISOString()]);
    if (res.rowCount) await audit(db, { organizationId: org, actor: SYSTEM, action: "reward.expired_batch", metadata: { count: res.rowCount } });
    return { expired: res.rowCount };
  },

  async generate_daily_metrics({ db, job, now }) {
    return snapshotOccupancy(db, { organizationId: orgOf(job), now });
  },

  // Capabilities that arrive in later phases. They report "skipped" so the dashboard is honest.
  sync_upcoming_classes: notImplemented("Live studio sync (Arketa provider)"),
  sync_recent_reservations: notImplemented("Live studio sync (Arketa provider)"),
  sync_attendance: notImplemented("Live studio sync (Arketa provider)"),
  sync_members: notImplemented("Live studio sync (Arketa provider)"),
  sync_purchases: notImplemented("Live studio sync (Arketa provider)"),
  evaluate_intro_offers: notImplemented("Introductory-offer evaluation"),
  evaluate_referrals: notImplemented("Referral evaluation"),
  update_wallet_passes: notImplemented("Wallet pass updates"),
};

