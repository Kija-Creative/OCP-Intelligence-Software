import { staffContext } from "@/lib/context";
import { formatLocal } from "@/lib/time";
import { ButtonLink, ErrorState, Notice, PageHeader, pct } from "@/components/shared/ui";
import { CampaignForm, type ClassChoice } from "@/components/campaigns/campaign-form";
import { SendingMode } from "@/components/campaigns/mode-banner";
import { safeLoad } from "@/components/campaigns/safe-load";
import { loadClassFacts } from "@/modules/campaigns/context";
import { loadSendTarget } from "@/modules/campaigns/send-target";
import { loadOccupancyConfig, upcomingClasses } from "@/modules/occupancy/service";

export const metadata = { title: "New campaign" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("campaigns.manage");
  const sp = await searchParams;
  const rawClass = Array.isArray(sp.classId) ? sp.classId[0] : sp.classId;
  const wantedClass = rawClass && UUID.test(rawClass) ? rawClass : undefined;

  const data = await safeLoad("new campaign options", () => ctx.run(async (tx) => {
    const { cfg: occ } = await loadOccupancyConfig(tx, ctx.org.id);
    const upcoming = await upcomingClasses(tx, { organizationId: ctx.org.id, now: ctx.now, withinHours: 24 * 14, locationIds: ctx.locationScope });
    const studios = (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id])).rows;
    const prog = (await tx.query<{ max_stamp_multiplier: number }>("select max_stamp_multiplier from loyalty_programs where organization_id = $1 and status = 'active'", [ctx.org.id])).rows[0];
    // A class named in ?classId= that is outside the 14-day list is still honoured if it is a real upcoming class of this organization.
    let extra: ClassChoice | null = null;
    let prefillProblem: string | undefined;
    if (wantedClass && !upcoming.some((c) => c.classId === wantedClass)) {
      const f = await loadClassFacts(tx, ctx.org.id, wantedClass);
      const allowed = f && f.status === "scheduled" && f.startsAt > ctx.now && (!ctx.locationScope || ctx.locationScope.includes(f.locationId));
      if (allowed) extra = { id: f.classId, label: `${f.className} · ${f.locationName} · ${formatLocal(f.startsAt, ctx.org.tz)} · ${f.confirmed}/${f.bookable} reserved`, locationName: f.locationName, quiet: false };
      else prefillProblem = "The class in the link is not an upcoming class you can promote, so it was not pre-selected.";
    }
    return { occ, upcoming, studios, programMax: prog?.max_stamp_multiplier ?? null, extra, prefillProblem };
  }));
  const target = await loadSendTarget(ctx.db, ctx.org.id);

  if (!data) return (<><PageHeader title="New campaign" /><ErrorState title="The form could not be loaded">Please reload the page.</ErrorState></>);

  const classes: ClassChoice[] = [
    ...(data.extra ? [data.extra] : []),
    ...data.upcoming.filter((c) => c.status === "scheduled").map((c) => ({
      id: c.classId,
      label: `${c.className} · ${c.locationName} · ${formatLocal(c.startsAt, ctx.org.tz)} · ${c.confirmed}/${c.bookableCapacity} reserved (${pct(c.fillPct)})`,
      locationName: c.locationName,
      quiet: c.fillPct < data.occ.lowOccupancyThreshold,
    })),
  ];
  const prefill = wantedClass && classes.some((c) => c.id === wantedClass) ? wantedClass : undefined;

  return (
    <>
      <PageHeader
        title="New campaign"
        subtitle="Creates a DRAFT. You will then build the recipient list, review who would be messaged and what it costs, and an owner or administrator approves it before anything is queued."
        actions={<ButtonLink href="/dashboard/campaigns" variant="secondary">Back to campaigns</ButtonLink>}
      />
      <div className="mb-6 rounded-2xl border border-line bg-card p-4"><SendingMode target={target} /></div>
      {data.prefillProblem && <div className="mb-6"><Notice tone="warn" title="Class not pre-selected">{data.prefillProblem}</Notice></div>}
      <div className="max-w-3xl">
        <CampaignForm
          classes={classes}
          studios={data.studios}
          defaults={{ classId: prefill, bonusMultiplier: data.programMax ? Math.min(data.occ.bonusMultiplier, data.programMax) : data.occ.bonusMultiplier }}
          programMax={data.programMax}
          tz={ctx.org.tz}
          restrictedStudios={Boolean(ctx.locationScope)}
          classLoadNote={ctx.locationScope ? "No upcoming classes were found at the studios you manage in the next 14 days." : undefined}
        />
      </div>
    </>
  );
}
