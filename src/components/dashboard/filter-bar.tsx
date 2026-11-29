import { buttonClass } from "@/components/shared/ui";

export interface FilterOption { value: string; label: string }

/**
 * GET-form filters (date range, studio, instructor, class type, membership type). Works
 * without JavaScript, is shareable as a URL, and every value is validated server-side.
 */
export function FilterBar({ range, studio, studios, instructor, instructors, classType, classTypes, membership }: {
  range: number;
  studio?: string;
  studios: FilterOption[];
  instructor?: string;
  instructors?: FilterOption[];
  classType?: string;
  classTypes?: FilterOption[];
  membership?: string;
}) {
  const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";
  return (
    <form method="get" className="no-print mb-6 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4" aria-label="Filters">
      <label className="flex flex-col text-sm font-semibold text-muted">Date range
        <select name="range" defaultValue={String(range)} className={sel}>
          <option value="7">Last 7 days</option><option value="28">Last 28 days</option><option value="90">Last 90 days</option>
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Studio
        <select name="studio" defaultValue={studio ?? ""} className={sel}>
          <option value="">All studios</option>
          {studios.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
      </label>
      {instructors && (
        <label className="flex flex-col text-sm font-semibold text-muted">Instructor
          <select name="instructor" defaultValue={instructor ?? ""} className={sel}>
            <option value="">All instructors</option>
            {instructors.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </label>
      )}
      {classTypes && (
        <label className="flex flex-col text-sm font-semibold text-muted">Class type
          <select name="classType" defaultValue={classType ?? ""} className={sel}>
            <option value="">All class types</option>
            {classTypes.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </label>
      )}
      <label className="flex flex-col text-sm font-semibold text-muted">Membership
        <select name="membership" defaultValue={membership ?? ""} className={sel}>
          <option value="">All</option><option value="unlimited">Unlimited</option><option value="class_pack">Class pack</option>
          <option value="intro_offer">Intro offer</option><option value="drop_in">Drop-in</option>
        </select>
      </label>
      <button type="submit" className={buttonClass.primary}>Apply</button>
    </form>
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEMBERSHIPS = ["unlimited", "class_pack", "intro_offer", "drop_in"];

/** Validates raw search params against this organization's own studios (no trusting the URL). */
export function parseFilters(
  sp: Record<string, string | string[] | undefined>,
  allowed: { studios: string[]; instructors?: string[]; classTypes?: string[] },
) {
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const pick = (v: string | undefined, list?: string[]) => (v && UUID.test(v) && (!list || list.includes(v)) ? v : undefined);
  const m = first(sp.membership);
  return {
    studio: pick(first(sp.studio), allowed.studios),
    instructor: pick(first(sp.instructor), allowed.instructors),
    classType: pick(first(sp.classType), allowed.classTypes),
    membership: m && MEMBERSHIPS.includes(m) ? m : undefined,
  };
}
