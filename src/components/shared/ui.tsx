import Link from "next/link";
import type { ReactNode } from "react";
import clsx from "clsx";
import { ScrollRegion } from "./scroll-region";

/**
 * Shared, server-safe UI primitives. Accessible by default (visible focus, >=16px text,
 * high contrast), responsive, and free of client JavaScript.
 */

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-3xl font-extrabold uppercase tracking-tight text-brand sm:text-4xl">{title}</h1>
        {subtitle && <p className="mt-1 max-w-3xl text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  );
}

export function Card({ children, className, title, action, padded = true }: { children: ReactNode; className?: string; title?: ReactNode; action?: ReactNode; padded?: boolean }) {
  return (
    // min-w-0: a grid/flex child holding a wide table must be allowed to shrink (the table scrolls inside its own wrapper).
    // overflow-wrap:anywhere lets long unbroken tokens (env var names, ids) wrap instead of widening the page on phones.
    <section className={clsx("min-w-0 rounded-2xl border border-line bg-card shadow-sm [overflow-wrap:anywhere]", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3">
          <h2 className="text-lg font-bold uppercase tracking-wide text-brand">{title}</h2>
          {action}
        </header>
      )}
      <div className={padded ? "p-5" : undefined}>{children}</div>
    </section>
  );
}

type Tone = "neutral" | "good" | "warn" | "bad" | "info" | "accent" | "brand";
const toneClass: Record<Tone, string> = {
  neutral: "bg-[#ebe8df] text-ink",
  good: "bg-[#d7efe2] text-[#0f4a2d]",
  warn: "bg-[#fbe8c8] text-[#6b3d03]",
  bad: "bg-[#f7d9d6] text-[#7a1913]",
  info: "bg-[#d6e6f3] text-[#13405f]",
  accent: "bg-accent text-accent-ink",
  brand: "bg-brand text-white",
};

export function Badge({ children, tone = "neutral", title }: { children: ReactNode; tone?: Tone; title?: string }) {
  return <span title={title} className={clsx("inline-flex items-center rounded-full px-2.5 py-0.5 text-sm font-semibold", toneClass[tone])}>{children}</span>;
}

/** Makes the data origin unmistakable: a mock is never presented as live. */
export function ModeBadge({ mode }: { mode: "mock" | "live" | "demo" | "preview" | "unverified" }) {
  const map = { mock: ["MOCK", "warn"], demo: ["DEMO DATA", "warn"], preview: ["PREVIEW", "warn"], live: ["LIVE", "good"], unverified: ["UNVERIFIED", "bad"] } as const;
  const [label, tone] = map[mode];
  return <Badge tone={tone}>{label}</Badge>;
}

export function Stat({ label, value, hint, estimate, tone = "neutral" }: { label: string; value: ReactNode; hint?: ReactNode; estimate?: boolean; tone?: "neutral" | "bad" | "good" | "warn" }) {
  return (
    <div className="rounded-2xl border border-line bg-card p-5 shadow-sm">
      <div className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-muted">
        {label}
        {estimate && <Badge tone="warn" title="Calculated estimate, not a recorded figure">ESTIMATE</Badge>}
      </div>
      <div className={clsx("mt-1 text-4xl font-extrabold tabular-nums", tone === "bad" ? "text-bad" : tone === "good" ? "text-good" : tone === "warn" ? "text-warn" : "text-ink")}>{value}</div>
      {hint && <div className="mt-1 text-sm text-muted">{hint}</div>}
    </div>
  );
}

export function Notice({ tone = "info", title, children }: { tone?: "info" | "warn" | "bad" | "good"; title?: string; children: ReactNode }) {
  const c = { info: "border-info bg-[#e8f1f8]", warn: "border-warn bg-[#fdf1dc]", bad: "border-bad bg-[#fbe6e4]", good: "border-good bg-[#e3f4eb]" }[tone];
  return (
    <div role={tone === "bad" ? "alert" : "status"} className={clsx("rounded-xl border-l-4 px-4 py-3", c)}>
      {title && <p className="font-bold">{title}</p>}
      <div className="text-[15px]">{children}</div>
    </div>
  );
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-2xl border border-dashed border-line bg-card px-6 py-10 text-center">
      <p className="text-lg font-bold text-brand">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-md text-muted">{children}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = "Something went wrong", children }: { title?: string; children?: ReactNode }) {
  return <Notice tone="bad" title={title}>{children ?? "Please try again. If the problem continues, contact support."}</Notice>;
}

const btn = "inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2 text-base font-bold transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50";
export const buttonClass = {
  primary: clsx(btn, "bg-brand text-white hover:bg-brand-2"),
  accent: clsx(btn, "bg-accent text-accent-ink hover:brightness-95"),
  secondary: clsx(btn, "border border-line bg-card text-brand hover:bg-[#efece4]"),
  danger: clsx(btn, "bg-bad text-white hover:brightness-95"),
};

export function ButtonLink({ href, children, variant = "primary", className }: { href: string; children: ReactNode; variant?: keyof typeof buttonClass; className?: string }) {
  return <Link href={href} className={clsx(buttonClass[variant], className)}>{children}</Link>;
}

export function Meter({ value, max = 100, label, tone = "brand" }: { value: number; max?: number; label: string; tone?: "brand" | "accent" | "bad" }) {
  const pct = Math.max(0, Math.min(100, max === 0 ? 0 : (value / max) * 100));
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="h-3 w-full overflow-hidden rounded-full bg-[#e5e1d6]">
      <div className={clsx("h-full rounded-full transition-[width] duration-500", tone === "brand" ? "bg-brand" : tone === "accent" ? "bg-accent" : "bg-bad")} style={{ width: `${pct}%` }} />
    </div>
  );
}

export const tableClass = {
  // `relative`: absolutely-positioned children (e.g. sr-only labels in header cells) must be contained by the scroll
  // wrapper, otherwise they sit outside it and silently widen the whole page on phones.
  wrap: "relative overflow-x-auto rounded-2xl border border-line bg-card",
  table: "w-full min-w-[640px] text-left text-[15px]",
  th: "whitespace-nowrap border-b border-line bg-[#efece4] px-4 py-2.5 text-sm font-bold uppercase tracking-wide text-muted",
  td: "border-b border-line/70 px-4 py-2.5 align-top",
};

export function Field({ label, htmlFor, hint, children }: { label: string; htmlFor: string; hint?: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="block font-semibold">{label}</label>
      {children}
      {hint && <p className="text-sm text-muted">{hint}</p>}
    </div>
  );
}
export const inputClass = "min-h-11 w-full rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base focus:border-brand";

export const pct = (x: number, digits = 0) => `${(x * 100).toFixed(digits)}%`;
export const money = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
export const num = (n: number) => new Intl.NumberFormat("en-US").format(n);

/** Day-of-week x hour occupancy heatmap, pure CSS (no chart library, no client JS). */
export function Heatmap({ cells, metric = "reserved" }: { cells: { dow: number; hour: number; classes: number; reserved: number; attended: number }[]; metric?: "reserved" | "attended" }) {
  if (cells.length === 0) return <EmptyState title="No completed classes in this range">Occupancy appears once classes have taken place.</EmptyState>;
  const hours = [...new Set(cells.map((c) => c.hour))].sort((a, b) => a - b);
  const days = [1, 2, 3, 4, 5, 6, 0];
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const by = new Map(cells.map((c) => [`${c.dow}:${c.hour}`, c] as const));
  const shade = (v: number) => `color-mix(in srgb, var(--brand) ${Math.round(8 + v * 92)}%, #ffffff)`;
  return (
    <div>
      <ScrollRegion label="Occupancy heatmap" className="overflow-x-auto">
      <table className="min-w-[560px] border-separate border-spacing-1 text-center text-sm" aria-label={`${metric} occupancy by weekday and hour`}>
        <thead>
          <tr><th className="w-14" />{days.map((d) => <th key={d} className="font-bold text-muted">{names[d]}</th>)}</tr>
        </thead>
        <tbody>
          {hours.map((h) => (
            <tr key={h}>
              <th scope="row" className="pr-2 text-right font-semibold text-muted">{h % 12 === 0 ? 12 : h % 12}{h < 12 ? "a" : "p"}</th>
              {days.map((d) => {
                const c = by.get(`${d}:${h}`);
                const v = c ? c[metric] : null;
                return (
                  <td key={d} title={c ? `${names[d]} ${h}:00 · ${c.classes} classes · ${Math.round((v ?? 0) * 100)}% ${metric}` : "No classes"}
                    className="h-9 rounded-md font-bold tabular-nums"
                    style={v === null ? { background: "#ece9e0", color: "#9b968a" } : { background: shade(v), color: v > 0.5 ? "#fff" : "var(--ink)" }}>
                    {v === null ? "–" : Math.round(v * 100)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      </ScrollRegion>
      <p className="mt-2 text-sm text-muted">Percent of bookable capacity ({metric}). Darker = fuller. Canceled classes excluded.</p>
    </div>
  );
}
