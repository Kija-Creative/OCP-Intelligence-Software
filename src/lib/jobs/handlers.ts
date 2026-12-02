import { SYSTEM } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { findLedgerDrift, enrollReservationInPromotions, processPendingAttendance } from "@/modules/loyalty/service";
import { evaluateMemberRisk } from "@/modules/retention/service";
import { evaluateFreedSpots, evaluateQuietClasses, evaluateWinBack, processCampaignQueue, recoverStuckNotifications } from "@/modules/campaigns/service";
import { reconcileCampaignAttribution } from "@/modules/attribution/service";
import { snapshotOccupancy } from "@/modules/occupancy/service";
import { walletCapabilities } from "@/modules/wallet/capabilities";
import { appleWebService } from "@/modules/wallet/apple-config";
import { notifyPassUpdates } from "@/modules/wallet/service";
import { Http2ApnsClient } from "@/modules/wallet/apns";
import { googleCredentialsFromEnv } from "@/modules/wallet/google";
import { updateGooglePasses } from "@/modules/wallet/google-updates";
import { resolveStudioSource } from "@/modules/arketa/factory";
import { runSync } from "@/modules/arketa/sync";
import { ProviderError } from "@/modules/arketa/errors";
import type { Resource } from "@/modules/arketa/types";
import { enqueueJob, NonRetryableError, type JobHandler, type JobType } from "./queue";

const orgOf = (job: { organization_id: string | null }) => {
  if (!job.organization_id) throw new Error("This job requires an organization");
  return job.organization_id;
};

const MAX_CONTINUATIONS = 20;

/**
 * Studio sync jobs. READ-ONLY toward the source. Skipped (with the reason) in demonstration mode or
 * whenever live access is not explicitly enabled. Unfinished work is continued by a follow-up job
 * (idempotent key), never dropped; rejected credentials go straight to dead-letter (no retry storms).
 */
function syncHandler(resources: Resource[], window: { backDays: number; aheadDays: number }): JobHandler {
  return async ({ db, job, now }) => {
    const org = orgOf(job);
    const src = await resolveStudioSource(db, org);
    if (!src.ok) return { skipped: true, reason: src.reason };

    const run = await runSync(db, {
      organizationId: org, connectionId: src.connectionId, provider: src.provider, resources, now,
      lookbackDays: window.backDays, lookaheadDays: window.aheadDays, maxPagesPerResource: 40,
    });

    const hardFailure = run.failedResources.find((f) => /credentials|HTTP 40[13]|mapping|not available/i.test(f.error));
    if (hardFailure) throw new NonRetryableError(`${hardFailure.resource}: ${hardFailure.error}`);
    if (run.failedResources.length) throw new ProviderError(run.failedResources.map((f) => `${f.resource}: ${f.error}`).join("; "), true);

    const unfinished = run.results.filter((r) => !r.complete);
    let continuation: string | null = null;
    if (unfinished.length) {
      const n = Number((job.payload as { continuation?: number }).continuation ?? 0);
      if (n >= MAX_CONTINUATIONS) throw new Error(`Sync still incomplete after ${MAX_CONTINUATIONS} continuation runs`);
      const base = job.idempotency_key.replace(/:c\d+$/, "");
      const r = await enqueueJob(db, { organizationId: org, jobType: job.job_type, idempotencyKey: `${base}:c${n + 1}`, payload: { continuation: n + 1 }, runAt: now });
      continuation = r.id;
    }
    return {
      complete: unfinished.length === 0, continuation,
      resources: run.results.map((r) => ({ resource: r.resource, pages: r.pages, fetched: r.fetched, upserted: r.upserted, rejected: r.rejected, skipped: r.skipped ?? null })),
    };
  };
}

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

  async evaluate_freed_spots({ db, job, now }) {
    return evaluateFreedSpots(db, { organizationId: orgOf(job), now });
  },

  async evaluate_win_back({ db, job, now }) {
    return evaluateWinBack(db, { organizationId: orgOf(job), now });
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
  // Reservations carry attendance when the source reports it (otherwise attendance arrives via CSV report import).
  sync_upcoming_classes: syncHandler(["locations", "rooms", "classes"], { backDays: 1, aheadDays: 21 }),
  sync_recent_reservations: syncHandler(["reservations"], { backDays: 7, aheadDays: 21 }),
  sync_attendance: syncHandler(["reservations"], { backDays: 3, aheadDays: 0 }),
  sync_members: syncHandler(["clients", "memberships"], { backDays: 0, aheadDays: 0 }),
  sync_purchases: syncHandler(["purchases"], { backDays: 7, aheadDays: 0 }),
  evaluate_intro_offers: notImplemented("Introductory-offer evaluation"),
  evaluate_referrals: notImplemented("Referral evaluation"),
  async update_wallet_passes({ db, job, now }) {
    const org = orgOf(job);
    const cap = walletCapabilities();
    if (!cap.apple.available && !cap.google.available) return { skipped: true, reason: `No live wallet platform: ${cap.apple.reason} ${cap.google.reason}` };
    const result: Record<string, unknown> = {};
    const apple = cap.apple.available ? appleWebService() : null;
    if (apple) result.apple = await notifyPassUpdates(db, { organizationId: org, passTypeId: apple.passTypeId, apns: new Http2ApnsClient({ cert: apple.credentials.signerCertificate, key: apple.credentials.signerPrivateKey, passphrase: apple.credentials.signerKeyPassphrase }), now });
    const google = cap.google.available ? googleCredentialsFromEnv() : null;
    if (google) {
      const slug = (await db.query<{ slug: string }>("select slug from organizations where id = $1", [org])).rows[0]?.slug ?? "org";
      result.google = await updateGooglePasses(db, { organizationId: org, orgSlug: slug, credentials: google, now });
    }
    return result;
  },
};

