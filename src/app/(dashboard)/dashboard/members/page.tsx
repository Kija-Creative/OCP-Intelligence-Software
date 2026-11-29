import Link from "next/link";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { Badge, ButtonLink, EmptyState, Notice, PageHeader, num, tableClass } from "@/components/shared/ui";
import { MemberFilters } from "@/components/members/member-filters";
import { Pager } from "@/components/members/pager";
import { RiskBadge } from "@/components/members/risk-factors";
import { fmtDate } from "@/components/reports/format";
import { listMembers, MEMBERSHIP_LABELS, PAGE_SIZE, parseMemberQuery } from "@/modules/reporting/members";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Members" };

export default async function MembersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("members.view");
  const sp = await searchParams;
  const studios = await ctx.run(async (tx) => (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id])).rows);
  const query = parseMemberQuery(sp, studios.map((s) => s.id));
  const result = await ctx.run((tx) => listMembers(tx, ctx.org.id, query));
  // Front desk can look members up, but the database hides risk scores and membership data from them.
  const limitedView = !hasPermission(ctx.session.role, "reports.view");
  const filtered = Boolean(query.search || query.riskClass || query.membershipType || query.loyalty || query.locationId || query.excluded);
  const params = {
    q: query.search, risk: query.riskClass, membership: query.membershipType, loyalty: query.loyalty, studio: query.locationId,
    outreach: query.excluded ? "excluded" : undefined, sort: query.sort === "name" ? undefined : query.sort,
  };

  return (
    <>
      <PageHeader title="Members" subtitle={`${num(result.total)} ${filtered ? "matching " : ""}member${result.total === 1 ? "" : "s"}. Arketa remains the system of record for memberships and bookings.`} />
      <MemberFilters query={query} studios={studios} />
      {limitedView && <div className="mb-4"><Notice tone="info" title="Limited view">Risk scores and membership details are not available to your role.</Notice></div>}
      {ctx.locationScope && <div className="mb-4"><Notice tone="info">Last-attended dates only reflect classes at your assigned studios.</Notice></div>}

      {result.rows.length === 0 ? (
        <EmptyState title={result.page > 1 ? "No members on this page" : filtered ? "No members match these filters" : "No members yet"}
          action={filtered || result.page > 1 ? <ButtonLink href="/dashboard/members" variant="secondary">Clear filters</ButtonLink> : undefined}>
          {filtered ? "Try a shorter search or remove a filter." : "Members appear here once the booking system has synced."}
        </EmptyState>
      ) : (
        <>
          <ScrollRegion className={tableClass.wrap}>
            <table className={tableClass.table + " min-w-[900px]"}>
              <caption className="sr-only">Members, 50 per page</caption>
              <thead>
                <tr>{["Name", "Home studio", "Membership", "Last attended", "Risk", "Stamps", "Status"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {result.rows.map((m) => (
                  <tr key={m.id}>
                    <th scope="row" className={tableClass.td + " text-left font-normal"}>
                      <Link className="font-semibold text-brand underline" href={`/dashboard/members/${m.id}`}>{m.firstName} {m.lastName}</Link>
                      {m.email && <div className="text-sm text-muted">{m.email}</div>}
                    </th>
                    <td className={tableClass.td}>{m.studioName ?? "–"}</td>
                    <td className={tableClass.td}>
                      {m.membershipType ? (
                        <>{MEMBERSHIP_LABELS[m.membershipType] ?? m.membershipType}
                          {m.membershipStatus && m.membershipStatus !== "active" && <span className="ml-1 text-sm text-muted">({m.membershipStatus})</span>}</>
                      ) : "–"}
                    </td>
                    <td className={tableClass.td}>{m.lastAttendedAt ? fmtDate(m.lastAttendedAt, ctx.org.tz) : <span className="text-muted">Never</span>}</td>
                    <td className={tableClass.td}>{m.riskClass ? <RiskBadge classification={m.riskClass} score={m.riskScore} /> : <span className="text-muted">Not scored</span>}</td>
                    <td className={tableClass.td + " tabular-nums"}>{m.loyaltyEnrolled ? num(m.lifetimeStamps ?? 0) : <span className="text-muted">Not enrolled</span>}</td>
                    <td className={tableClass.td}>
                      <div className="flex flex-wrap gap-1">
                        <Badge tone={m.status === "active" ? "good" : "neutral"}>{m.status}</Badge>
                        {m.excluded && <Badge tone="warn" title="Excluded from automated outreach">Excluded</Badge>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
          <Pager basePath="/dashboard/members" params={params} page={result.page} pageCount={result.pageCount} total={result.total} pageSize={PAGE_SIZE} />
        </>
      )}
    </>
  );
}
