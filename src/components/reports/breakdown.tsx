import { Meter, num, pct, tableClass } from "@/components/shared/ui";
import type { GroupRow } from "@/modules/occupancy/service";
import type { BucketCount } from "@/modules/reporting/studio";
import { ScrollRegion } from "@/components/shared/scroll-region";

/** Reserved and attended occupancy per hour or weekday, one meter pair per row (no client JS). */
export function OccupancyBars({ rows, caption, labelHeader }: { rows: GroupRow[]; caption: string; labelHeader: string }) {
  if (rows.length === 0) return <p className="text-muted">No held classes in this range.</p>;
  return (
    <ScrollRegion className={tableClass.wrap}>
      <table className={tableClass.table + " min-w-[520px]"}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{[labelHeader, "Classes", "Reserved", "Attended"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row" className={tableClass.td + " text-left font-semibold"}>{r.label}</th>
              <td className={tableClass.td + " tabular-nums"}>{num(r.classes)}</td>
              <td className={tableClass.td + " min-w-36"}>
                <div className="flex items-center gap-2"><div className="flex-1"><Meter value={r.reserved * 100} label={`${r.label} reserved occupancy`} /></div><span className="w-12 text-right font-bold tabular-nums">{pct(r.reserved)}</span></div>
              </td>
              <td className={tableClass.td + " min-w-36"}>
                <div className="flex items-center gap-2"><div className="flex-1"><Meter value={r.attended * 100} label={`${r.label} attended occupancy`} tone="accent" /></div><span className="w-12 text-right font-bold tabular-nums">{pct(r.attended)}</span></div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}

/** Instructor / class type performance table. */
export function BreakdownTable({ rows, caption, labelHeader }: { rows: GroupRow[]; caption: string; labelHeader: string }) {
  if (rows.length === 0) return <p className="text-muted">No held classes in this range.</p>;
  return (
    <ScrollRegion className={tableClass.wrap}>
      <table className={tableClass.table}>
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{[labelHeader, "Classes", "Reserved", "Attended", "Cancellation rate", "No-show rate"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <th scope="row" className={tableClass.td + " text-left font-semibold"}>{r.label}</th>
              <td className={tableClass.td + " tabular-nums"}>{num(r.classes)}</td>
              <td className={tableClass.td + " tabular-nums"}>{pct(r.reserved)}</td>
              <td className={tableClass.td + " tabular-nums"}>{pct(r.attended)}</td>
              <td className={tableClass.td + " tabular-nums"}>{pct(r.cancellationRate, 1)}</td>
              <td className={tableClass.td + " tabular-nums"}>{pct(r.noShowRate, 1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}

/** Horizontal bars for a bucketed distribution (booking lead time, cancellation timing). */
export function DistributionBars({ buckets, noun }: { buckets: BucketCount[]; noun: string }) {
  const max = Math.max(1, ...buckets.map((b) => b.count));
  return (
    <ul className="space-y-2" aria-label={`${noun} distribution`}>
      {buckets.map((b) => (
        <li key={b.key} className="grid grid-cols-[7rem_1fr_5.5rem] items-center gap-2 sm:grid-cols-[9.5rem_1fr_7rem] sm:gap-3">
          <span className="font-semibold">{b.label}</span>
          <Meter value={b.count} max={max} label={`${b.label}: ${b.count} ${noun}`} />
          <span className="text-right tabular-nums"><strong>{num(b.count)}</strong> <span className="text-muted">({pct(b.share)})</span></span>
        </li>
      ))}
    </ul>
  );
}
