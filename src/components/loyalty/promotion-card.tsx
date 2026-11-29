import { CalendarDays } from "lucide-react";
import { Badge } from "@/components/shared/ui";
import type { PromotionView } from "@/modules/loyalty/portal";
import { fmtDay, plural } from "@/components/member/format";

/** An active promotion with its published terms (never abbreviated or reworded). */
export function PromotionCard({ p, tz }: { p: PromotionView; tz: string }) {
  return (
    <li className="rounded-2xl border border-line bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="accent">{p.multiplier}x STAMPS</Badge>
        <Badge tone={p.status === "enrolled" ? "good" : "neutral"}>{p.status === "enrolled" ? "YOU'RE IN" : "OPEN TO YOU"}</Badge>
      </div>
      <h3 className="mt-2 text-xl font-extrabold leading-tight">{p.name}</h3>
      <p className="mt-1 flex items-center gap-1.5 text-base text-muted"><CalendarDays aria-hidden className="h-4 w-4 shrink-0" />{fmtDay(p.startsAt, tz)} to {fmtDay(p.endsAt, tz)}</p>
      {p.status === "enrolled" && (
        <p className="mt-2 text-base font-semibold">
          {plural(p.enrolledClasses, "booking")} under this promotion{p.upcomingEnrolledClasses > 0 ? `, ${p.upcomingEnrolledClasses} still to come` : ""}.
        </p>
      )}
      <p className="mt-2 text-base">{p.howItApplies}</p>
      {p.scope.length > 0 && <ul className="mt-1 text-base text-muted">{p.scope.map((s) => <li key={s}>{s}</li>)}</ul>}
      {p.perMemberCap !== null && <p className="mt-1 text-base text-muted">Up to {plural(p.perMemberCap, "bonus stamp")} per member.</p>}
      <p className="mt-3 rounded-lg bg-[#f3f1ea] px-3 py-2 text-base"><span className="font-semibold">Terms: </span>{p.terms}</p>
    </li>
  );
}
