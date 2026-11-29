import { notFound } from "next/navigation";
import { staffContext } from "@/lib/context";
import { listEnrollmentCandidates } from "@/modules/demo/tools";
import { Badge, Card, Field, Notice, PageHeader, inputClass, tableClass } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";
import { formatLocal } from "@/lib/time";
import { attendAction, bookAction, heldAction, schedulerAction } from "./actions";

export const metadata = { title: "Demonstration tools" };

export default async function DemoToolsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await staffContext("settings.manage");
  if (!ctx.isDemoData || !ctx.org.isDemo) notFound();
  const sp = await searchParams;

  const candidates = await listEnrollmentCandidates(ctx.db, ctx.org.id, 5);
  const enrolled = (await ctx.db.query<{ id: string; first_name: string; stamps: number }>(
    `select m.id, m.first_name, a.lifetime_stamps as stamps from loyalty_accounts a join members m on m.id = a.member_id
      where a.organization_id = $1 order by a.lifetime_stamps asc, m.external_id limit 40`, [ctx.org.id])).rows;
  const classes = (await ctx.db.query<{ id: string; name: string | null; location: string; starts_at: Date; promo: boolean }>(
    `select c.id, ct.name, l.name as location, c.starts_at,
            exists (select 1 from campaigns k where k.target_class_id = c.id and k.promotion_id is not null) as promo
       from classes c join locations l on l.id = c.location_id left join class_types ct on ct.id = c.class_type_id
      where c.organization_id = $1 and c.status = 'scheduled' and c.starts_at > $2 order by promo desc, c.starts_at limit 25`, [ctx.org.id, ctx.now.toISOString()])).rows;

  return (
    <>
      <PageHeader title="Demonstration tools" subtitle="Simulate what the studio system would report, so the whole workflow can be shown without a live connection." actions={<Badge tone="warn">DEMO DATA ONLY</Badge>} />
      <div className="space-y-6">
        <Notice tone="warn" title="These actions write simulated records (source “demo”)">
          They exist only for demonstration organizations and are unavailable in any real deployment. After each action the scheduler runs, exactly as it would after a real sync.
        </Notice>
        {sp.msg && <Notice tone="good"><span data-testid="demo-flash">{sp.msg}</span></Notice>}

        <Card title="1 · Members who can enroll (public enrollment form)">
          <p className="mb-3 text-muted">Use one of these on <code>/enroll/{ctx.org.slug}</code>: the form verifies email + last 4 digits of the phone on file.</p>
          <div className={tableClass.wrap}>
            <table className={tableClass.table} data-testid="enroll-candidates">
              <thead><tr>{["Name", "Email", "Phone last 4"].map((h) => <th key={h} className={tableClass.th}>{h}</th>)}</tr></thead>
              <tbody>{candidates.map((c) => (<tr key={c.id}><td className={tableClass.td}>{c.firstName}</td><td className={tableClass.td} data-testid="cand-email">{c.email}</td><td className={tableClass.td} data-testid="cand-last4">{c.phoneLast4}</td></tr>))}</tbody>
            </table>
          </div>
        </Card>

        <Card title="2 · Studio reports verified attendance">
          <form action={attendAction} className="flex flex-wrap items-end gap-3" data-testid="form-attend">
            <Field label="Enrolled member" htmlFor="am"><select id="am" name="memberId" className={inputClass} required>{enrolled.map((m) => <option key={m.id} value={m.id}>{m.first_name} ({m.stamps} stamps)</option>)}</select></Field>
            <Field label="Classes attended" htmlFor="ac"><input id="ac" name="count" type="number" min={1} max={15} defaultValue={5} className={inputClass} /></Field>
            <SubmitButton pendingLabel="Simulating…">Simulate attendance</SubmitButton>
          </form>
        </Card>

        <Card title="3 · Member books a promoted class, then it is held">
          <div className="grid gap-4 lg:grid-cols-2">
            {([["Book", bookAction, "form-book"], ["Class held + check-in", heldAction, "form-held"]] as const).map(([label, action, id]) => (
              <form key={id} action={action} className="space-y-3" data-testid={id}>
                <Field label="Member" htmlFor={`${id}m`}><select id={`${id}m`} name="memberId" className={inputClass}>{enrolled.map((m) => <option key={m.id} value={m.id}>{m.first_name} ({m.stamps} stamps)</option>)}</select></Field>
                <Field label="Class" htmlFor={`${id}c`}><select id={`${id}c`} name="classId" className={inputClass}>{classes.map((c) => <option key={c.id} value={c.id}>{c.promo ? "★ " : ""}{c.name ?? "Class"} · {c.location} · {formatLocal(c.starts_at, ctx.org.tz)}</option>)}</select></Field>
                <SubmitButton variant="secondary" pendingLabel="Simulating…">{label}</SubmitButton>
              </form>
            ))}
          </div>
          <p className="mt-3 text-sm text-muted">★ marks classes that have a campaign (and therefore a bonus-stamp promotion).</p>
        </Card>

        <Card title="4 · Run the scheduler now">
          <form action={schedulerAction}><SubmitButton pendingLabel="Running…">Run scheduler</SubmitButton></form>
        </Card>
      </div>
    </>
  );
}
