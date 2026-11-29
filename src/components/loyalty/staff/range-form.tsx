import { buttonClass } from "@/components/shared/ui";

/** Date-range-only GET form for pages whose data is not studio-specific (works without JavaScript). */
export function RangeForm({ range }: { range: number }) {
  return (
    <form method="get" className="no-print mb-6 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4" aria-label="Filters">
      <label className="flex flex-col text-sm font-semibold text-muted">Date range
        <select name="range" defaultValue={String(range)} className="min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base text-ink">
          <option value="7">Last 7 days</option><option value="28">Last 28 days</option><option value="90">Last 90 days</option>
        </select>
      </label>
      <button type="submit" className={buttonClass.primary}>Apply</button>
    </form>
  );
}
