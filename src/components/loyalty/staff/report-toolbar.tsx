import Link from "next/link";
import { buttonClass } from "@/components/shared/ui";
import { PrintButton } from "./print-button";

/** Period picker (GET form, works without JavaScript) plus Print. Hidden when printing. */
export function ReportToolbar({ kind, value, max }: { kind: "weekly" | "monthly"; value: string; max: string }) {
  return (
    <div className="no-print mb-6 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4">
      <form method="get" className="flex flex-wrap items-end gap-3" aria-label="Choose period">
        <label className="flex flex-col text-sm font-semibold text-muted">
          {kind === "weekly" ? "Week ending" : "Month"}
          <input type={kind === "weekly" ? "date" : "month"} name={kind === "weekly" ? "end" : "month"} defaultValue={value} max={max} required className="min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base text-ink focus:border-brand" />
        </label>
        <button type="submit" className={buttonClass.secondary}>Show</button>
      </form>
      <PrintButton />
      <Link href="/dashboard/reports" className={buttonClass.secondary}>All reports</Link>
    </div>
  );
}
