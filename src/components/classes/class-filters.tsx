import Link from "next/link";
import clsx from "clsx";
import { buttonClass } from "@/components/shared/ui";

const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";
export const WINDOW_DAYS = [1, 3, 7, 14, 28] as const;

export interface ClassQuery {
  when: "upcoming" | "past";
  days: number;
  studio?: string;
  instructor?: string;
  classType?: string;
  canceled: boolean;
}

const qs = (q: ClassQuery, over: Partial<ClassQuery> = {}) => {
  const m = { ...q, ...over };
  const sp = new URLSearchParams();
  if (m.when !== "upcoming") sp.set("when", m.when);
  if (m.days !== 7) sp.set("days", String(m.days));
  if (m.studio) sp.set("studio", m.studio);
  if (m.instructor) sp.set("instructor", m.instructor);
  if (m.classType) sp.set("classType", m.classType);
  if (m.canceled) sp.set("canceled", "1");
  const s = sp.toString();
  return s ? `/dashboard/classes?${s}` : "/dashboard/classes";
};

/** Upcoming / past toggle plus studio, instructor and class type filters (GET form, no JavaScript needed). */
export function ClassFilters({ query, studios, instructors, classTypes }: {
  query: ClassQuery;
  studios: { id: string; name: string }[];
  instructors: { id: string; name: string }[];
  classTypes: { id: string; name: string }[];
}) {
  const tab = (when: ClassQuery["when"], label: string) => (
    <Link href={qs(query, { when })} aria-current={query.when === when ? "page" : undefined}
      className={clsx(buttonClass.secondary, query.when === when && "!bg-brand !text-white")}>{label}</Link>
  );
  return (
    <div className="no-print mb-6 space-y-3">
      <nav aria-label="Time period" className="flex gap-2">{tab("upcoming", "Upcoming classes")}{tab("past", "Past classes")}</nav>
      <form method="get" aria-label="Class filters" className="flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4">
        {query.when === "past" && <input type="hidden" name="when" value="past" />}
        <label className="flex flex-col text-sm font-semibold text-muted">{query.when === "past" ? "Looking back" : "Looking ahead"}
          <select name="days" defaultValue={String(query.days)} className={sel}>
            {WINDOW_DAYS.map((d) => <option key={d} value={d}>{d === 1 ? "1 day" : `${d} days`}</option>)}
          </select>
        </label>
        <label className="flex flex-col text-sm font-semibold text-muted">Studio
          <select name="studio" defaultValue={query.studio ?? ""} className={sel}>
            <option value="">All studios</option>{studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col text-sm font-semibold text-muted">Instructor
          <select name="instructor" defaultValue={query.instructor ?? ""} className={sel}>
            <option value="">All instructors</option>{instructors.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col text-sm font-semibold text-muted">Class type
          <select name="classType" defaultValue={query.classType ?? ""} className={sel}>
            <option value="">All class types</option>{classTypes.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="flex min-h-11 items-center gap-2 font-semibold">
          <input type="checkbox" name="canceled" value="1" defaultChecked={query.canceled} className="size-5" /> Include canceled classes
        </label>
        <button type="submit" className={buttonClass.primary}>Apply</button>
      </form>
    </div>
  );
}
