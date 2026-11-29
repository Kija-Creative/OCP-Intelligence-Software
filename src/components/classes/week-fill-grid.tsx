import Link from "next/link";
import clsx from "clsx";
import { ScrollRegion } from "@/components/shared/scroll-region";
import type { GridCell, StudioGrid } from "@/modules/reporting/week-grid";

const MAX_DOTS = 10;

/** One dot per spot (scaled down above 10), filled = reserved. Decorative: the count beside it is the accessible value. */
function Dots({ cell }: { cell: GridCell }) {
  const total = Math.max(1, Math.min(MAX_DOTS, cell.capacity));
  const filled = cell.capacity <= MAX_DOTS ? Math.min(total, cell.confirmed) : Math.round((cell.confirmed / cell.capacity) * total);
  return (
    <span aria-hidden className="flex flex-wrap justify-center gap-[3px]">
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={clsx("h-2 w-2 rounded-full border", i < filled ? "border-brand bg-brand" : "border-[#9b968a] bg-transparent")} />
      ))}
    </span>
  );
}

function Cell({ cell, day, time }: { cell: GridCell | null; day: string; time: string }) {
  if (!cell) return <td className="border-b border-line/70 px-1 py-2 text-center text-muted"><span aria-hidden>·</span><span className="sr-only">No class</span></td>;
  const stateText = cell.state === "quiet" ? ", quiet" : cell.state === "full" ? ", full" : "";
  const name = `${day} ${time}: ${cell.confirmed} of ${cell.capacity} booked${cell.classes > 1 ? ` across ${cell.classes} classes` : ""}${stateText}`;
  // The accessible name of a link is built from its content, so it always contains the visible text ("4/8", "Quiet");
  // the screen-reader-only prefix adds the day and time (WCAG 2.5.3 Label in Name).
  const body = (
    <>
      <span className="sr-only">{day} {time}: </span>
      <Dots cell={cell} />
      <span className="mt-1 block text-sm font-bold tabular-nums">{cell.confirmed}/{cell.capacity}</span>
      {cell.state === "quiet" && <span className="block text-xs font-bold uppercase tracking-wide text-[#7a4a05]">Quiet</span>}
      {cell.state === "full" && <span className="block text-xs font-semibold uppercase tracking-wide text-good">Full</span>}
    </>
  );
  const cls = clsx("block min-h-14 rounded-lg px-1 py-1.5 text-center", cell.state === "quiet" ? "bg-[#fcecc8] ring-1 ring-[#e8b04a]" : "");
  return (
    <td className="border-b border-line/70 p-1 align-top">
      {cell.classes === 1
        ? <Link href={`/dashboard/classes/${cell.classIds[0]}`} className={clsx(cls, "hover:bg-[#efece4]", cell.state === "quiet" && "hover:bg-[#f8dfa4]")}>{body}</Link>
        : <div role="group" aria-label={name} className={cls}>{body}</div>}
    </td>
  );
}

/** Week-at-a-glance grid for one studio. */
export function WeekFillGrid({ grid }: { grid: StudioGrid }) {
  return (
    <ScrollRegion className="relative overflow-x-auto" label={`${grid.name} class fill grid`}>
      <table className="w-full min-w-[640px] border-separate border-spacing-0 text-left">
        <caption className="sr-only">{grid.name}: booked spots out of bookable spots for each class, by start time and day</caption>
        <thead>
          <tr>
            <th scope="col" className="w-20 border-b border-line px-2 py-2 text-sm font-bold uppercase tracking-wide text-muted">Start</th>
            {grid.days.map((d) => <th key={d.key} scope="col" className="whitespace-nowrap border-b border-line px-1 py-2 text-center text-sm font-bold uppercase tracking-wide text-muted">{d.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {grid.rows.map((r) => (
            <tr key={r.key}>
              <th scope="row" className="whitespace-nowrap border-b border-line/70 px-2 py-2 text-sm font-semibold">{r.time}</th>
              {r.cells.map((c, i) => <Cell key={grid.days[i].key} cell={c} day={grid.days[i].label} time={r.time} />)}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
