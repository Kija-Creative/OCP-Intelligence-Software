"use client";

import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ScrollRegion } from "@/components/shared/scroll-region";

export interface TrendDatum {
  /** ISO local Monday, e.g. 2026-03-09 */
  weekStart: string;
  classes: number;
  /** 0-100 */
  reserved: number;
  /** 0-100 */
  attended: number;
  partial: boolean;
}

const label = (weekStart: string, partial: boolean) =>
  `${new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${weekStart}T00:00:00Z`))}${partial ? "*" : ""}`;

/**
 * Weekly pooled occupancy for held classes: reserved (solid) and attended (dashed) so the two
 * series differ by line style as well as colour. Includes the same numbers as a table for screen
 * readers and anyone who prefers exact values.
 */
export function WeeklyTrendChart({ data, caption }: { data: TrendDatum[]; caption: string }) {
  const rows = data.map((d) => ({ ...d, label: label(d.weekStart, d.partial) }));
  const summary = `${caption}. ${rows.map((r) => `Week of ${r.label}: ${r.reserved}% reserved, ${r.attended}% attended`).join("; ")}.`;
  return (
    <figure className="space-y-3">
      <div role="img" aria-label={summary} className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 640, height: 288 }}>
          <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
            <CartesianGrid stroke="var(--line)" vertical={false} />
            <XAxis dataKey="label" tick={{ fill: "var(--muted)", fontSize: 14 }} tickLine={false} axisLine={{ stroke: "var(--line)" }} />
            <YAxis domain={[0, 100]} unit="%" width={52} tick={{ fill: "var(--muted)", fontSize: 14 }} tickLine={false} axisLine={false} />
            <Tooltip
              cursor={{ stroke: "var(--muted)", strokeDasharray: "3 3" }}
              contentStyle={{ borderRadius: 12, border: "1px solid var(--line)", background: "var(--card)", color: "var(--ink)", fontSize: 15 }}
              formatter={(v, name) => [`${v}%`, String(name)]}
              labelFormatter={(l, payload) => {
                const p = payload?.[0]?.payload as (TrendDatum & { label: string }) | undefined;
                return p ? `Week of ${l} · ${p.classes} held class${p.classes === 1 ? "" : "es"}${p.partial ? " (week in progress)" : ""}` : String(l);
              }}
            />
            <Legend verticalAlign="top" height={32} wrapperStyle={{ fontSize: 15, color: "var(--ink)" }} />
            <Line type="monotone" dataKey="reserved" name="Reserved" stroke="var(--brand)" strokeWidth={2} dot={{ r: 4, fill: "var(--brand)", stroke: "var(--card)", strokeWidth: 2 }} activeDot={{ r: 6 }} isAnimationActive={false} />
            <Line type="monotone" dataKey="attended" name="Attended" stroke="var(--warn)" strokeWidth={2} strokeDasharray="6 4" dot={{ r: 4, fill: "var(--warn)", stroke: "var(--card)", strokeWidth: 2 }} activeDot={{ r: 6 }} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <figcaption className="text-sm text-muted">
        {caption} * marks the current week: only classes held so far are included.
      </figcaption>
      <details>
        <summary className="cursor-pointer font-semibold text-brand underline">Show the data as a table</summary>
        <ScrollRegion className="mt-2 overflow-x-auto rounded-2xl border border-line bg-card">
          <table className="w-full min-w-[420px] text-left text-[15px]">
            <caption className="sr-only">Weekly reserved and attended occupancy</caption>
            <thead>
              <tr>{["Week of", "Held classes", "Reserved", "Attended"].map((h) => <th key={h} scope="col" className="border-b border-line bg-[#efece4] px-4 py-2.5 text-sm font-bold uppercase tracking-wide text-muted">{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.weekStart}>
                  <th scope="row" className="border-b border-line/70 px-4 py-2.5 font-semibold">{r.label}</th>
                  <td className="border-b border-line/70 px-4 py-2.5 tabular-nums">{r.classes}</td>
                  <td className="border-b border-line/70 px-4 py-2.5 tabular-nums">{r.reserved}%</td>
                  <td className="border-b border-line/70 px-4 py-2.5 tabular-nums">{r.attended}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollRegion>
      </details>
    </figure>
  );
}
