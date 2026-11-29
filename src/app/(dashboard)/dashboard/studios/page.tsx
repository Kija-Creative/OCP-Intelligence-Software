import Link from "next/link";
import { parseRange, staffContext } from "@/lib/context";
import { FilterBar, parseFilters } from "@/components/dashboard/filter-bar";
import { Card, EmptyState, Meter, PageHeader, num, pct } from "@/components/shared/ui";
import { studioSummaries } from "@/modules/reporting/studio";

export const metadata = { title: "Studios" };

export default async function StudiosPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const range = parseRange(sp.range, ctx.now);

  // Row-level security already limits `locations` to the studios this person may see.
  const studios = await ctx.run(async (tx) => (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id])).rows);
  const f = parseFilters(sp, { studios: studios.map((s) => s.id) });
  const scope = f.studio ? [f.studio] : ctx.locationScope;
  const cards = await ctx.run((tx) => studioSummaries(tx, { organizationId: ctx.org.id, from: range.from, to: range.to, now: ctx.now, locationIds: scope, membershipType: f.membership }));

  const carry = new URLSearchParams({ range: String(range.days), ...(f.membership ? { membership: f.membership } : {}) }).toString();

  return (
    <>
      <PageHeader title="Studios" subtitle={`${range.label}. Reserved occupancy covers non-canceled classes in the range, including those still to come; attended occupancy covers held classes. Both use bookable capacity.`} />
      <FilterBar range={range.days} studio={f.studio} studios={studios.map((s) => ({ value: s.id, label: s.name }))} membership={f.membership} />

      {cards.length === 0 ? (
        <EmptyState title="No studios to show">Studios appear once the booking system has synced, or you have not been assigned to a studio.</EmptyState>
      ) : (
        <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {cards.map((s) => (
            <Card key={s.locationId} title={s.name} action={<Link className="font-semibold text-brand underline" href={`/dashboard/studios/${s.locationId}?${carry}`} aria-label={`Performance details for ${s.name}`}>Details</Link>}>
              {s.classesHeld + s.classesUpcoming === 0 ? (
                <p className="text-muted">No classes in this range{s.classesCanceled ? ` (${s.classesCanceled} canceled)` : ""}.</p>
              ) : (
                <div className="space-y-4">
                  <div className="space-y-2">
                    <div>
                      <div className="flex items-baseline justify-between"><span className="font-semibold">Reserved occupancy</span><span className="text-xl font-extrabold tabular-nums">{pct(s.reservedOccupancy)}</span></div>
                      <Meter value={s.reservedOccupancy * 100} label={`${s.name} reserved occupancy`} />
                    </div>
                    <div>
                      <div className="flex items-baseline justify-between"><span className="font-semibold">Attended occupancy</span><span className="text-xl font-extrabold tabular-nums">{s.classesHeld ? pct(s.attendedOccupancy) : "–"}</span></div>
                      <Meter value={s.attendedOccupancy * 100} label={`${s.name} attended occupancy`} tone="accent" />
                    </div>
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                    <dt className="text-muted">Classes held</dt><dd className="text-right font-bold tabular-nums">{num(s.classesHeld)}</dd>
                    <dt className="text-muted">Open spots ahead</dt><dd className="text-right font-bold tabular-nums">{num(s.openSpotsAhead)} <span className="font-normal text-muted">of {num(s.bookableAhead)}</span></dd>
                    <dt className="text-muted">Cancellation rate</dt><dd className="text-right font-bold tabular-nums">{pct(s.cancellationRate, 1)}</dd>
                    <dt className="text-muted">No-show rate</dt><dd className="text-right font-bold tabular-nums">{pct(s.noShowRate, 1)}</dd>
                  </dl>
                  {s.classesCanceled > 0 && <p className="text-muted">{num(s.classesCanceled)} canceled class{s.classesCanceled === 1 ? "" : "es"} excluded from every figure.</p>}
                </div>
              )}
            </Card>
          ))}
        </div>
      )}
    </>
  );
}
