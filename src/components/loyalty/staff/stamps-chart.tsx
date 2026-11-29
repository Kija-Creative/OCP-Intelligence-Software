"use client";

import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ScrollRegion } from "@/components/shared/scroll-region";

export interface WeeklyPoint { weekStart: string; label: string; earned: number; bonus: number }

/* Validated categorical slots 1 and 2 (blue, orange); the tooltip, legend and table below carry identity so colour is never the only cue. */
const EARNED = "#257de0";
const BONUS = "#f47230";
const GRID = "#d9d5c9";

function ChartTooltip({ active, payload, label }: { active?: boolean; payload?: { dataKey?: string | number; value?: number }[]; label?: string | number }) {
  if (!active || !payload?.length) return null;
  const v = (k: string) => payload.find((p) => p.dataKey === k)?.value ?? 0;
  return (
    <div className="rounded-xl border border-line bg-card px-3 py-2 text-base shadow-md">
      <p className="font-semibold text-muted">Week of {label}</p>
      <p><span className="text-xl font-extrabold tabular-nums">{v("earned")}</span> <span className="text-muted">stamps from classes</span></p>
      <p><span className="text-xl font-extrabold tabular-nums">{v("bonus")}</span> <span className="text-muted">bonus stamps</span></p>
    </div>
  );
}

/** Weekly stamps awarded (by the week of the class), split into class stamps and promotion bonus stamps. */
export function StampsChart({ data }: { data: WeeklyPoint[] }) {
  const total = data.reduce((s, d) => s + d.earned + d.bonus, 0);
  return (
    <figure className="space-y-3">
      <div role="img" aria-label={`Stamps awarded per week: ${total} in total across ${data.length} weeks. A table with the same figures follows.`} className="h-72 w-full">
        <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 640, height: 288 }}>
          <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="22%">
            <CartesianGrid vertical={false} stroke={GRID} strokeDasharray="3 3" />
            <XAxis dataKey="label" tick={{ fontSize: 16, fill: "#566058" }} tickLine={false} axisLine={{ stroke: GRID }} minTickGap={12} />
            <YAxis allowDecimals={false} width={44} tick={{ fontSize: 16, fill: "#566058" }} tickLine={false} axisLine={false} />
            <Tooltip content={<ChartTooltip />} cursor={{ fill: "rgba(15,23,19,0.06)" }} />
            <Legend verticalAlign="top" height={36} iconType="rect" wrapperStyle={{ fontSize: 16 }} />
            <Bar dataKey="earned" name="Class stamps" stackId="s" fill={EARNED} stroke="#ffffff" strokeWidth={2} isAnimationActive={false} />
            <Bar dataKey="bonus" name="Bonus (promotions)" stackId="s" fill={BONUS} stroke="#ffffff" strokeWidth={2} radius={[4, 4, 0, 0]} isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      <figcaption>
        <details>
          <summary className="min-h-11 cursor-pointer py-2 font-semibold text-brand underline">Show as a table</summary>
          <ScrollRegion className="overflow-x-auto rounded-2xl border border-line">
            <table className="w-full min-w-[320px] text-left text-[15px]">
              <caption className="sr-only">Stamps awarded per week</caption>
              <thead><tr>{["Week of", "Class stamps", "Bonus stamps"].map((h) => <th key={h} scope="col" className="whitespace-nowrap border-b border-line bg-[#efece4] px-4 py-2.5 text-sm font-bold uppercase tracking-wide text-muted">{h}</th>)}</tr></thead>
              <tbody>
                {data.map((d) => (
                  <tr key={d.weekStart}>
                    <th scope="row" className="border-b border-line/70 px-4 py-2 font-semibold">{d.label}</th>
                    <td className="border-b border-line/70 px-4 py-2 tabular-nums">{d.earned}</td>
                    <td className="border-b border-line/70 px-4 py-2 tabular-nums">{d.bonus}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        </details>
      </figcaption>
    </figure>
  );
}
