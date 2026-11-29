import Link from "next/link";
import { Badge, Card, EmptyState, Notice, num, pct } from "@/components/shared/ui";
import type { Reliability } from "@/modules/attribution/stats";
import type { StudioCampaign } from "@/modules/reporting/studio";

const RELIABILITY: Record<Reliability, { label: string; tone: "bad" | "warn" | "neutral" | "good" }> = {
  no_holdout: { label: "No holdout: observational only", tone: "bad" },
  insufficient_sample: { label: "Sample too small", tone: "warn" },
  not_significant: { label: "No confirmed effect", tone: "neutral" },
  significant: { label: "Differs from holdout", tone: "good" },
};

/**
 * Campaigns that targeted this studio, with the attribution module's own reliability flag and
 * caveat. Occupancy moves for many reasons, so nothing here says a campaign caused a change.
 */
export function StudioCampaigns({ campaigns }: { campaigns: StudioCampaign[] }) {
  return (
    <div className="space-y-4">
      <Notice tone="info" title="Reading these results">
        Only campaigns that name this studio are listed. A lift figure is meaningful only when it was measured against a randomised holdout group; without one, it is context, not cause.
      </Notice>
      {campaigns.length === 0 ? (
        <EmptyState title="No campaigns have run for this studio">Campaigns that target this studio appear here after they start sending.</EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {campaigns.map((c) => {
            const r = c.results;
            const rel = r ? RELIABILITY[r.bookingLift.reliability] : null;
            return (
              <Card key={c.id} title={<Link href={`/dashboard/campaigns/${c.id}`} className="underline">{c.name}</Link>} action={<Badge>{c.status}</Badge>}>
                {!r || !rel ? <p className="text-muted">Results are not available.</p> : (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2"><Badge tone="info">{c.objective.replace(/_/g, " ")}</Badge><Badge tone={rel.tone}>{rel.label}</Badge></div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                      <dt className="text-muted">Messages sent</dt><dd className="font-bold tabular-nums">{num(r.sent)}</dd>
                      <dt className="text-muted">Treatment / holdout</dt><dd className="font-bold tabular-nums">{num(r.treatment)} / {num(r.holdout)}</dd>
                      <dt className="text-muted">Direct bookings</dt><dd className="font-bold tabular-nums">{num(r.directBookings)}</dd>
                      {r.bookingLift.reliability !== "no_holdout" && (
                        <>
                          <dt className="text-muted">Booking rate</dt>
                          <dd className="tabular-nums">{pct(r.bookingLift.rateTreatment, 1)} treated vs {pct(r.bookingLift.rateHoldout, 1)} holdout</dd>
                          <dt className="text-muted">Difference (95% interval)</dt>
                          <dd className="tabular-nums">{(r.bookingLift.lift * 100).toFixed(1)} pts ({(r.bookingLift.ciLow * 100).toFixed(1)} to {(r.bookingLift.ciHigh * 100).toFixed(1)})</dd>
                        </>
                      )}
                    </dl>
                    <p className="text-muted">{r.bookingLiftNote}</p>
                    <p className="text-muted">{r.caveat}</p>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
