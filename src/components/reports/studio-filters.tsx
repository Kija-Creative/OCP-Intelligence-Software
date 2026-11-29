import { buttonClass } from "@/components/shared/ui";

const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";

/**
 * Filters for one studio's performance page: range, instructor, class type and membership. The
 * studio itself comes from the URL path, so (unlike the shared FilterBar) there is no studio picker.
 */
export function StudioDetailFilters({ range, instructor, instructors, classType, classTypes, membership }: {
  range: number;
  instructor?: string;
  instructors: { id: string; name: string }[];
  classType?: string;
  classTypes: { id: string; name: string }[];
  membership?: string;
}) {
  return (
    <form method="get" aria-label="Filters" className="no-print mb-6 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4">
      <label className="flex flex-col text-sm font-semibold text-muted">Date range
        <select name="range" defaultValue={String(range)} className={sel}>
          <option value="7">Last 7 days</option><option value="28">Last 28 days</option><option value="90">Last 90 days</option>
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Instructor
        <select name="instructor" defaultValue={instructor ?? ""} className={sel}>
          <option value="">All instructors</option>
          {instructors.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Class type
        <select name="classType" defaultValue={classType ?? ""} className={sel}>
          <option value="">All class types</option>
          {classTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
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
