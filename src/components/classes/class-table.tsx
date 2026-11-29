import Link from "next/link";
import { Badge, Meter, num, pct, tableClass } from "@/components/shared/ui";
import { fmtDateTime, fmtHours, fmtPct } from "@/components/reports/format";
import { classBadges, type ClassListItem } from "@/modules/reporting/studio";
import type { OccupancyConfig } from "@/config/defaults";
import { ScrollRegion } from "@/components/shared/scroll-region";

/** Class list: capacity, who is booked, how it compares with the same slot, and status badges. */
export function ClassTable({ items, cfg, tz, mode }: { items: ClassListItem[]; cfg: OccupancyConfig; tz: string; mode: "upcoming" | "past" }) {
  return (
    <ScrollRegion className={tableClass.wrap}>
      <table className={tableClass.table + " min-w-[1000px]"}>
        <caption className="sr-only">{mode === "upcoming" ? "Upcoming classes" : "Past classes"}</caption>
        <thead>
          <tr>
            {["Class", "Studio", mode === "upcoming" ? "Starts" : "Held", "Capacity", "Confirmed", "Remaining", "Fill", "Typical for slot", mode === "upcoming" ? "Recent cancels" : "Attended", "Status"]
              .map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {items.map((c) => {
            const badges = classBadges(c, cfg);
            return (
              <tr key={c.classId}>
                <th scope="row" className={tableClass.td + " text-left font-normal"}>
                  <Link className="font-semibold text-brand underline" href={`/dashboard/classes/${c.classId}`}>{c.className}</Link>
                  <div className="text-sm text-muted">{c.instructorName ?? "No instructor"}</div>
                </th>
                <td className={tableClass.td + " whitespace-nowrap"}>{c.locationName}</td>
                <td className={tableClass.td + " whitespace-nowrap"}>{fmtDateTime(c.startsAt, tz)}<div className="text-sm text-muted">{fmtHours(c.hoursUntil)}</div></td>
                <td className={tableClass.td + " tabular-nums"}>{c.bookableCapacity}{c.bookableCapacity !== c.capacity && <span className="text-sm text-muted"> of {c.capacity}</span>}</td>
                <td className={tableClass.td + " tabular-nums"}>{c.confirmed}{c.waitlisted > 0 && <span className="text-sm text-muted"> (+{c.waitlisted} waitlist)</span>}</td>
                <td className={tableClass.td + " tabular-nums"}>{c.remaining}</td>
                <td className={tableClass.td + " min-w-28"}>
                  <div className="font-bold tabular-nums">{pct(c.fillPct)}</div>
                  <Meter value={c.fillPct * 100} label={`${c.className} reserved fill`} tone={c.fillPct < cfg.lowOccupancyThreshold ? "accent" : "brand"} />
                </td>
                <td className={tableClass.td + " tabular-nums"}>{fmtPct(c.historicalFillPct)}</td>
                <td className={tableClass.td + " tabular-nums"}>
                  {mode === "upcoming" ? num(c.recentCancellations) : <>{c.attended} in{c.noShow > 0 && <span className="text-sm text-muted">, {c.noShow} no-show</span>}</>}
                </td>
                <td className={tableClass.td}>
                  <div className="flex flex-wrap gap-1">
                    {badges.map((b) => <Badge key={b.key} tone={b.tone}>{b.label}</Badge>)}
                    {c.status === "completed" && badges.length === 0 && <Badge>Held</Badge>}
                    {c.status === "scheduled" && badges.length === 0 && <span className="text-muted">No flag</span>}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
