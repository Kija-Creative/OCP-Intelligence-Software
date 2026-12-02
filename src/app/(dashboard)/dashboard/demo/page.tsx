import { notFound } from "next/navigation";
import { staffContext } from "@/lib/context";
import { listEnrollmentCandidates } from "@/modules/demo/tools";
import { Badge, Card, Field, Notice, PageHeader, inputClass, tableClass } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";
import { formatLocal } from "@/lib/time";
import { attendAction, bookAction, heldAction, lateCancelAction, schedulerAction } from "./actions";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Demonstration tools" };

export default async function DemoToolsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await staffContext("settings.manage");
  if (!ctx.isDemoData || !ctx.org.isDemo) notFound();
  const sp = await searchParams;

  const candidates = await listEnrollmentCandidates(ctx.db, ctx.org.id, 5);
  const enrolled = (await ctx.db.query<{ id: string; first_name: string; stamps: number }>(
    `select m.id, m.first_name, a.lifetime_stamps as stamps from loyalty_accounts a join members m on m.id = a.member_id
      where a.organization_id = $1 order by a.enrolled_at desc, m.external_id limit 40`, [ctx.org.id])).rows;
  // Pairs of (member the campaign invited and who is enrolled in loyalty) x (the class promoted to them).
  const pairSql = (booked: boolean) => `
    select m.id as member_id, m.first_name, cl.id as class_id, ct.name, l.name as location, cl.starts_at
      from campaign_recipients cr
      join campaigns k on k.id = cr.campaign_id and k.promotion_id is not null and k.target_class_id is not null
      join classes cl on cl.id = k.target_class_id and cl.status = 'scheduled' and cl.starts_at > $2
      join members m on m.id = cr.member_id
      join loyalty_accounts a on a.member_id = m.id and a.status = 'active'
      join locations l on l.id = cl.location_id
      left join class_types ct on ct.id = cl.class_type_id
     where cr.organization_id = $1 and cr.status in ('queued', 'sent')
       and ${booked ? "exists" : "not exists"} (select 1 from reservations r where r.class_id = cl.id and r.member_id = m.id and r.status = 'confirmed')
     order by cl.starts_at, m.external_id limit 30`;
  type Pair = { member_id: string; first_name: string; class_id: string; name: string | null; location: string; starts_at: Date };
  const bookPairs = (await ctx.db.query<Pair>(pairSql(false), [ctx.org.id, ctx.now.toISOString()])).rows;
  const heldPairs = (await ctx.db.query<Pair>(pairSql(true), [ctx.org.id, ctx.now.toISOString()])).rows;

  // Upcoming classes (2 to 24 hours away) with someone booked: a late cancellation here leaves a spot to offer.
  const cancelable = (await ctx.db.query<{ id: string; name: string | null; location: string; starts_at: Date; confirmed: number; capacity: number }>(
    `select cl.id, ct.name, l.name as location, cl.starts_at, cl.bookable_capacity as capacity,
            (select count(*)::int from reservations r where r.class_id = cl.id and r.status = 'confirmed') as confirmed
       from classes cl join locations l on l.id = cl.location_id left join class_types ct on ct.id = cl.class_type_id
      where cl.organization_id = $1 and cl.status = 'scheduled' and cl.starts_at between $2::timestamptz + interval '2 hours' and $2::timestamptz + interval '24 hours'
        and exists (select 1 from reservations r where r.class_id = cl.id and r.status = 'confirmed')
      order by cl.starts_at, l.name limit 30`, [ctx.org.id, ctx.now.toISOString()])).rows;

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
          <ScrollRegion className={tableClass.wrap}>
            <table className={tableClass.table} data-testid="enroll-candidates">
              <thead><tr>{["Name", "Email", "Phone last 4"].map((h) => <th key={h} className={tableClass.th}>{h}</th>)}</tr></thead>
              <tbody>{candidates.map((c) => (<tr key={c.id}><td className={tableClass.td}>{c.firstName}</td><td className={tableClass.td} data-testid="cand-email">{c.email}</td><td className={tableClass.td} data-testid="cand-last4">{c.phoneLast4}</td></tr>))}</tbody>
            </table>
          </ScrollRegion>
        </Card>

        <Card title="2 · Studio reports verified attendance">
          <form action={attendAction} className="flex flex-wrap items-end gap-3" data-testid="form-attend">
            <Field label="Enrolled member" htmlFor="am"><select id="am" name="memberId" className={inputClass} required>{enrolled.map((m) => <option key={m.id} value={m.id}>{m.first_name} ({m.stamps} stamps)</option>)}</select></Field>
            <Field label="Classes attended" htmlFor="ac"><input id="ac" name="count" type="number" min={1} max={15} defaultValue={5} className={inputClass} /></Field>
            <SubmitButton pendingLabel="Simulating…">Simulate attendance</SubmitButton>
          </form>
        </Card>

        <Card title="3 · An invited member books the promoted class, then it is held">
          <p className="mb-3 text-muted">Pairs come from real campaign recipients (messaged, enrolled in loyalty) and the class that was promoted to them. Start and approve a quiet-class campaign first.</p>
          <div className="grid gap-4 lg:grid-cols-2">
            {([["Book", bookAction, "form-book", bookPairs], ["Class held + check-in", heldAction, "form-held", heldPairs]] as const).map(([label, action, id, pairs]) => (
              <form key={id} action={action} className="space-y-3" data-testid={id}>
                <Field label={label === "Book" ? "Invited member and promoted class (not yet booked)" : "Booked member and promoted class"} htmlFor={`${id}p`}>
                  <select id={`${id}p`} name="pair" className={inputClass} disabled={pairs.length === 0}>
                    {pairs.length === 0 ? <option value="">None available</option> : pairs.map((c) => (
                      <option key={`${c.member_id}|${c.class_id}`} value={`${c.member_id}|${c.class_id}`}>{c.first_name} → {c.name ?? "Class"} · {c.location} · {formatLocal(c.starts_at, ctx.org.tz)}</option>))}
                  </select>
                </Field>
                <SubmitButton variant="secondary" pendingLabel="Simulating…">{label}</SubmitButton>
              </form>
            ))}
          </div>
        </Card>

        <Card title="4 · A member cancels late or calls in">
          <p className="mb-3 text-muted">One booked member is marked as a late cancellation. Nobody is penalised: the spot is offered to members who might fill it, for bonus stamps, as a draft under Campaigns.</p>
          <form action={lateCancelAction} className="flex flex-wrap items-end gap-3" data-testid="form-late-cancel">
            <Field label="Upcoming class (2 to 24 hours away)" htmlFor="lc">
              <select id="lc" name="classId" className={inputClass} disabled={cancelable.length === 0}>
                {cancelable.length === 0 ? <option value="">None available</option> : cancelable.map((c) => (
                  <option key={c.id} value={c.id}>{c.name ?? "Class"} · {c.location} · {formatLocal(c.starts_at, ctx.org.tz)} ({c.confirmed}/{c.capacity} booked)</option>))}
              </select>
            </Field>
            <SubmitButton variant="secondary" pendingLabel="Simulating…">Simulate late cancellation</SubmitButton>
          </form>
        </Card>

        <Card title="5 · Run the scheduler now">
          <form action={schedulerAction}><SubmitButton pendingLabel="Running…">Run scheduler</SubmitButton></form>
        </Card>
      </div>
    </>
  );
}
