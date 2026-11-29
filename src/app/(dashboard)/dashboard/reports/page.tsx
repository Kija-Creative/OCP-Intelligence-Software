import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal } from "@/lib/time";
import { ButtonLink, Card, EmptyState, Notice, PageHeader, buttonClass, inputClass, num, tableClass } from "@/components/shared/ui";
import { EXPORT_META, EXPORT_TYPES } from "@/modules/reporting/exports";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Reports" };

export default async function ReportsPage() {
  const ctx = await staffContext("reports.view");
  const canExport = hasPermission(ctx.session.role, "reports.export");

  let studios: { id: string; name: string }[] = [];
  let recent: { at: Date; who: string | null; type: string; range: string | null; rows: number | null }[] = [];
  try {
    const r = await ctx.run(async (tx) => {
      const s = await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id]);
      const a = canExport
        ? await tx.query<{ created_at: Date; who: string | null; type: string; range: string | null; rows: string | null }>(
            `select a.created_at, su.full_name as who, a.entity_id as type, a.metadata->>'range' as range, a.metadata->>'row_count' as rows
               from audit_logs a left join staff_users su on su.id = a.actor_user_id
              where a.organization_id = $1 and a.action = 'report.exported' order by a.created_at desc, a.id limit 8`, [ctx.org.id])
        : { rows: [] };
      return { s: s.rows, a: a.rows };
    });
    studios = r.s.filter((s) => !ctx.locationScope || ctx.locationScope.includes(s.id));
    recent = r.a.map((x) => ({ at: x.created_at, who: x.who, type: x.type, range: x.range, rows: x.rows === null ? null : Number(x.rows) }));
  } catch {
    studios = [];
  }

  return (
    <>
      <PageHeader title="Reports" subtitle="Printable management summaries and CSV exports. Every export is recorded in the audit log." />

      <div className="space-y-8">
        <section aria-labelledby="rep-print" className="space-y-3">
          <h2 id="rep-print" className="text-xl font-extrabold uppercase text-brand">Management summaries (print)</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Card title="Weekly">
              <p className="mb-4 text-muted">Seven days of occupancy, retention, loyalty, rewards, campaigns and paid sales on one printable page.</p>
              <ButtonLink href="/dashboard/reports/weekly">Open weekly report</ButtonLink>
            </Card>
            <Card title="Monthly">
              <p className="mb-4 text-muted">The same summary for a whole calendar month. Pick any past month.</p>
              <ButtonLink href="/dashboard/reports/monthly">Open monthly report</ButtonLink>
            </Card>
          </div>
        </section>

        <section aria-labelledby="rep-csv" className="space-y-3">
          <h2 id="rep-csv" className="text-xl font-extrabold uppercase text-brand">CSV exports</h2>
          {!canExport && (
            <Notice tone="warn" title="Your role can view reports but not export them">Exports need the “reports.export” permission. Ask an owner or administrator if you need one.</Notice>
          )}
          <Notice tone="info" title="What is in an export">
            Member-level files carry the member id and first name only, never e-mail addresses or phone numbers. Cells are written so spreadsheet apps cannot run them as formulas. Pick a preset range, or custom dates (custom dates win when both are filled).
          </Notice>
          <div className="grid gap-4 lg:grid-cols-2">
            {EXPORT_TYPES.map((type) => {
              const meta = EXPORT_META[type];
              return (
                <Card key={type} title={meta.label}>
                  <form method="get" action={`/api/reports/${type}`} className="space-y-3" aria-label={`Export ${meta.label}`}>
                    <p className="text-[15px]">{meta.description}</p>
                    <p className="text-sm text-muted"><span className="font-semibold">Personal data:</span> {meta.personalData}</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col text-sm font-semibold text-muted">Range
                        <select name="range" defaultValue="28" disabled={!canExport} className={inputClass}>
                          <option value="7">Last 7 days</option><option value="28">Last 28 days</option><option value="90">Last 90 days</option>
                        </select>
                      </label>
                      <label className="flex flex-col text-sm font-semibold text-muted">Studio
                        <select name="studio" defaultValue="" disabled={!canExport || !meta.supportsStudio} className={inputClass}>
                          <option value="">{meta.supportsStudio ? "All studios" : "Not available"}</option>
                          {meta.supportsStudio && studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                        </select>
                      </label>
                      <label className="flex flex-col text-sm font-semibold text-muted">Or from
                        <input type="date" name="from" disabled={!canExport} className={inputClass} />
                      </label>
                      <label className="flex flex-col text-sm font-semibold text-muted">to
                        <input type="date" name="to" disabled={!canExport} className={inputClass} />
                      </label>
                    </div>
                    <button type="submit" disabled={!canExport} className={buttonClass.primary}>Download CSV</button>
                  </form>
                </Card>
              );
            })}
          </div>
        </section>

        {canExport && (
          <Card title="Recent exports" padded={false}>
            {recent.length === 0 ? (
              <div className="p-5"><EmptyState title="No exports yet">Each download is listed here with who made it.</EmptyState></div>
            ) : (
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Most recent report exports</caption>
                  <thead><tr>{["When", "Who", "Report", "Range", "Rows"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {recent.map((r, i) => (
                      <tr key={i}>
                        <td className={tableClass.td}>{formatLocal(r.at, ctx.org.tz)}</td>
                        <td className={tableClass.td}>{r.who ?? "Unknown"}</td>
                        <td className={tableClass.td}>{EXPORT_META[r.type as keyof typeof EXPORT_META]?.label ?? r.type}</td>
                        <td className={tableClass.td}>{r.range ?? "–"}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{r.rows === null ? "–" : num(r.rows)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </Card>
        )}
      </div>
    </>
  );
}
