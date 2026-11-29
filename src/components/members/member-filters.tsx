import { buttonClass } from "@/components/shared/ui";
import { MEMBERSHIP_LABELS, MEMBERSHIP_TYPES, MEMBER_SORTS, RISK_CLASSES, RISK_LABELS, type MemberQuery } from "@/modules/reporting/members";

const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";

/** GET-form filters for the member directory: shareable URL, works without JavaScript. */
export function MemberFilters({ query, studios }: { query: MemberQuery; studios: { id: string; name: string }[] }) {
  return (
    <form method="get" role="search" aria-label="Find members" className="no-print mb-6 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4">
      <label className="flex min-w-56 flex-1 flex-col text-sm font-semibold text-muted">Search name or email
        <input type="search" name="q" defaultValue={query.search ?? ""} maxLength={100} autoComplete="off" placeholder="Part of a name or email"
          className="min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base font-normal text-ink" />
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Risk class
        <select name="risk" defaultValue={query.riskClass ?? ""} className={sel}>
          <option value="">All</option>
          {RISK_CLASSES.map((c) => <option key={c} value={c}>{RISK_LABELS[c]}</option>)}
          <option value="unscored">Not scored yet</option>
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Membership
        <select name="membership" defaultValue={query.membershipType ?? ""} className={sel}>
          <option value="">All</option>
          {MEMBERSHIP_TYPES.map((t) => <option key={t} value={t}>{MEMBERSHIP_LABELS[t]}</option>)}
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Loyalty
        <select name="loyalty" defaultValue={query.loyalty ?? ""} className={sel}>
          <option value="">All</option><option value="yes">Enrolled</option><option value="no">Not enrolled</option>
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Home studio
        <select name="studio" defaultValue={query.locationId ?? ""} className={sel}>
          <option value="">All studios</option>
          {studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Outreach
        <select name="outreach" defaultValue={query.excluded ? "excluded" : ""} className={sel}>
          <option value="">All members</option><option value="excluded">Excluded only</option>
        </select>
      </label>
      <label className="flex flex-col text-sm font-semibold text-muted">Sort by
        <select name="sort" defaultValue={query.sort} className={sel}>
          {Object.entries(MEMBER_SORTS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
      </label>
      <button type="submit" className={buttonClass.primary}>Search</button>
    </form>
  );
}
