import Link from "next/link";
import { notFound } from "next/navigation";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { Badge, ButtonLink, Card, EmptyState, Notice, PageHeader, Stat, num, pct, tableClass } from "@/components/shared/ui";
import { DistributionBars } from "@/components/reports/breakdown";
import { fmtDate, fmtDateTime, fmtHours, fmtPct } from "@/components/reports/format";
import { loadOccupancyConfig } from "@/modules/occupancy/service";
import { classBadges, classInvestigation } from "@/modules/reporting/studio";
import { MEMBERSHIP_LABELS, UUID_RE } from "@/modules/reporting/members";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Class" };

const STATUS_TONE = { confirmed: "good", waitlisted: "info", canceled: "neutral", late_canceled: "warn" } as const;

export default async function ClassPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await staffContext("reports.view");
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const canSeeMembers = hasPermission(ctx.session.role, "members.view");
  const canDraft = hasPermission(ctx.session.role, "campaigns.manage");

  const { c, cfg } = await ctx.run(async (tx) => ({
    cfg: (await loadOccupancyConfig(tx, ctx.org.id)).cfg,
    c: await classInvestigation(tx, { organizationId: ctx.org.id, classId: id, now: ctx.now, includeRoster: canSeeMembers }),
  }));
  // A class at a studio this person is not assigned to is hidden by row-level security: not found.
  if (!c) notFound();
  const tz = ctx.org.tz;
  const started = c.startsAt <= ctx.now;
  const upcoming = c.status === "scheduled" && !started;
  const badges = classBadges({ status: c.status, fillPct: c.fillPct, remaining: Math.max(0, c.bookableCapacity - c.reservations.confirmed), bookableCapacity: c.bookableCapacity }, cfg);
  const h = c.history;

  return (
    <>
      <PageHeader title={c.className}
        subtitle={`${c.locationName} · ${fmtDateTime(c.startsAt, tz)} (${fmtHours(c.hoursUntil)})${c.instructorName ? ` · ${c.instructorName}` : ""}`}
        actions={<>
          <ButtonLink href="/dashboard/classes" variant="secondary">All classes</ButtonLink>
          {canDraft && upcoming && <ButtonLink href={`/dashboard/campaigns/new?classId=${c.classId}`} variant="accent">Draft a quiet-class campaign</ButtonLink>}
        </>} />
      <div className="mb-6 flex flex-wrap gap-2">
        <Badge tone={c.status === "canceled" ? "bad" : c.status === "completed" ? "neutral" : "info"}>{c.status}</Badge>
        {badges.map((b) => <Badge key={b.key} tone={b.tone}>{b.label}</Badge>)}
      </div>
      {c.status === "canceled" && <div className="mb-6"><Notice tone="warn" title="This class was canceled">It is excluded from every occupancy figure. Reservations are shown for the record.</Notice></div>}

      <div className="space-y-6">
        <section aria-labelledby="cap" className="space-y-3">
          <h2 id="cap" className="sr-only">Capacity and fill</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Bookable spots" value={num(c.bookableCapacity)} hint={c.heldSpots > 0 ? `${num(c.capacity)} total, ${num(c.heldSpots)} held back from booking. Fill uses bookable spots.` : `${num(c.capacity)} total, none held back`} />
            <Stat label="Confirmed" value={num(c.reservations.confirmed)} hint={`${pct(c.fillPct)} reserved · ${num(Math.max(0, c.bookableCapacity - c.reservations.confirmed))} spots remaining`} />
            <Stat label="Waitlist" value={num(c.reservations.waitlisted)} hint={c.waitlistCount !== c.reservations.waitlisted ? `Booking system reports ${num(c.waitlistCount)}` : "Matches the booking system"} />
            <Stat label="Checked in" value={started ? num(c.attendance.checkedIn) : "–"} hint={started ? `${pct(c.attendedPct)} attended occupancy` : "Class has not started yet"} />
          </div>
        </section>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card title="Reservations">
            <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2">
              {([["Confirmed", c.reservations.confirmed, "confirmed"], ["Waitlisted", c.reservations.waitlisted, "waitlisted"], ["Canceled", c.reservations.canceled, "canceled"], ["Late canceled", c.reservations.lateCanceled, "late_canceled"]] as const).map(([label, n, k]) => (
                <div key={k} className="contents"><dt><Badge tone={STATUS_TONE[k]}>{label}</Badge></dt><dd className="text-right text-xl font-bold tabular-nums">{num(n)}</dd></div>
              ))}
            </dl>
          </Card>
          <Card title="Attendance">
            {!started ? <p className="text-muted">The class has not started, so there is no attendance yet.</p> : (
              <div className="space-y-2">
                <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2">
                  <dt>Checked in</dt><dd className="text-right text-xl font-bold tabular-nums">{num(c.attendance.checkedIn)}</dd>
                  <dt>No-show</dt><dd className="text-right text-xl font-bold tabular-nums">{num(c.attendance.noShow)}</dd>
                  <dt>Confirmed, no attendance recorded</dt><dd className="text-right text-xl font-bold tabular-nums">{num(c.attendance.notRecorded)}</dd>
                </dl>
                {c.attendance.checkedIn !== c.attendance.checkedInVerified && (
                  <p className="text-muted">{num(c.attendance.checkedIn - c.attendance.checkedInVerified)} check-in(s) are not verified by the booking system and do not earn stamps.</p>
                )}
              </div>
            )}
          </Card>
        </div>

        <Card title="When reservations were canceled">
          {c.cancellationTiming.total === 0 ? <p className="text-muted">No reservations were canceled for this class.</p> : (
            <div className="space-y-3">
              <DistributionBars buckets={c.cancellationTiming.buckets} noun="cancellations" />
              {c.cancellationTiming.unknownTiming > 0 && <p className="text-muted">{num(c.cancellationTiming.unknownTiming)} cancellation(s) have no timestamp from the booking system and are not bucketed.</p>}
              <p className="text-muted">Hours between the cancellation and the class start.</p>
            </div>
          )}
        </Card>

        <Card title="Compared with the same slot">
          {h.classes === 0 ? (
            <EmptyState title="No earlier classes at this slot">There are no held classes at this studio on this weekday and start hour in the previous {h.weeks} weeks to compare with.</EmptyState>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <Stat label="This class, reserved" value={pct(c.fillPct)} hint={upcoming ? "Still filling" : "Final reservations"} />
                <Stat label="Typical reserved" value={fmtPct(h.reservedOccupancy)} hint={`Pooled over ${h.classes} class${h.classes === 1 ? "" : "es"} in ${h.weeks} weeks`} />
                <Stat label="Typical attended" value={fmtPct(h.attendedOccupancy)} hint="Verified check-ins ÷ bookable spots" />
              </div>
              <ScrollRegion className={tableClass.wrap}>
                <table className={tableClass.table + " min-w-[520px]"}>
                  <caption className="sr-only">Most recent classes at the same studio, weekday and hour</caption>
                  <thead><tr>{["Date", "Bookable", "Reserved", "Attended", "No-show"].map((x) => <th key={x} scope="col" className={tableClass.th}>{x}</th>)}</tr></thead>
                  <tbody>
                    {h.recent.map((r) => (
                      <tr key={r.classId}>
                        <th scope="row" className={tableClass.td + " text-left font-normal"}><Link className="font-semibold text-brand underline" href={`/dashboard/classes/${r.classId}`}>{fmtDate(r.startsAt, tz)}</Link></th>
                        <td className={tableClass.td + " tabular-nums"}>{r.bookable}</td>
                        <td className={tableClass.td + " tabular-nums"}>{r.confirmed} ({pct(r.bookable ? r.confirmed / r.bookable : 0)})</td>
                        <td className={tableClass.td + " tabular-nums"}>{r.attended} ({pct(r.bookable ? r.attended / r.bookable : 0)})</td>
                        <td className={tableClass.td + " tabular-nums"}>{r.noShow}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            </div>
          )}
        </Card>

        <Card title="Roster" padded={false}>
          {!canSeeMembers ? (
            <div className="p-5"><Notice tone="info">Member names are only shown to roles with member access.</Notice></div>
          ) : c.roster.length === 0 ? (
            <div className="p-5"><EmptyState title="No reservations for this class" /></div>
          ) : (
            <ScrollRegion className={tableClass.wrap + " border-0"}>
              <table className={tableClass.table + " min-w-[760px]"}>
                <caption className="sr-only">Members booked into this class</caption>
                <thead><tr>{["Member", "Booking", "Booked", "Payment", "Attendance"].map((x) => <th key={x} scope="col" className={tableClass.th}>{x}</th>)}</tr></thead>
                <tbody>
                  {c.roster.map((r) => (
                    <tr key={r.memberId}>
                      <th scope="row" className={tableClass.td + " text-left font-normal"}><Link className="font-semibold text-brand underline" href={`/dashboard/members/${r.memberId}`}>{r.firstName} {r.lastName}</Link></th>
                      <td className={tableClass.td}><Badge tone={STATUS_TONE[r.status as keyof typeof STATUS_TONE] ?? "neutral"}>{r.status.replace("_", " ")}</Badge>
                        {r.canceledAt && <div className="text-sm text-muted">{fmtDateTime(r.canceledAt, tz)}</div>}</td>
                      <td className={tableClass.td}>{fmtDateTime(r.bookedAt, tz)}</td>
                      <td className={tableClass.td}>{MEMBERSHIP_LABELS[r.paymentType] ?? r.paymentType}</td>
                      <td className={tableClass.td}>
                        {r.attendance === "checked_in" ? <Badge tone={r.attendanceVerified ? "good" : "warn"}>{r.attendanceVerified ? "Checked in" : "Checked in (unverified)"}</Badge>
                          : r.attendance === "no_show" ? <Badge tone="bad">No-show</Badge>
                          : <span className="text-muted">{started && r.status === "confirmed" ? "Not recorded" : "–"}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </Card>
      </div>
    </>
  );
}
