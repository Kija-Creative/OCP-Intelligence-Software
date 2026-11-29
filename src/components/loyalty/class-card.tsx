import { Clock, MapPin } from "lucide-react";
import clsx from "clsx";
import { Badge, buttonClass } from "@/components/shared/ui";
import type { RecommendedClass } from "@/modules/loyalty/portal";
import { fmtDateTime, plural } from "@/components/member/format";

/**
 * A suggested class. The Book button exists ONLY when a verified booking URL was found (see
 * verifiedBookingLink); otherwise the member is told to book in the studio app. No link is ever invented.
 */
export function ClassCard({ c, tz }: { c: RecommendedClass; tz: string }) {
  return (
    <li className="rounded-2xl border border-line bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xl font-extrabold leading-tight">{c.className}</p>
          {c.instructorName && <p className="text-base text-muted">with {c.instructorName}</p>}
        </div>
        <Badge tone={c.spotsLeft <= 2 ? "warn" : "good"}>{plural(c.spotsLeft, "spot")} left</Badge>
      </div>
      <p className="mt-2 flex items-center gap-1.5 text-base font-semibold"><Clock aria-hidden className="h-4 w-4 shrink-0" />{fmtDateTime(c.startsAt, tz)}</p>
      <p className="mt-0.5 flex items-center gap-1.5 text-base"><MapPin aria-hidden className="h-4 w-4 shrink-0" />{c.studioName}</p>
      {c.reasons.length > 0 && (
        <ul aria-label="Why this class" className="mt-2 flex flex-wrap gap-1.5">
          {c.reasons.map((r) => <li key={r} className="rounded-full bg-[#ebe8df] px-2.5 py-0.5 text-base">{r}</li>)}
        </ul>
      )}
      {c.link ? (
        <a href={c.link.url} target="_blank" rel="noopener noreferrer" className={clsx(buttonClass.primary, "mt-3 w-full active:scale-[0.97]")}>
          Book<span className="sr-only"> {c.className} (opens the booking page in a new tab)</span>
        </a>
      ) : (
        <p className="mt-3 rounded-xl bg-[#f3f1ea] px-3 py-2 text-base font-semibold">Book in the studio app</p>
      )}
    </li>
  );
}
