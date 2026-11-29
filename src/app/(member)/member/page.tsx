import Link from "next/link";
import { redirect } from "next/navigation";
import { CalendarCheck, MapPin } from "lucide-react";
import { memberContext } from "@/lib/context";
import { Card, EmptyState, Notice } from "@/components/shared/ui";
import { LoyaltyCard } from "@/components/loyalty/stamp-card";
import { ReadyReward } from "@/components/loyalty/reward-card";
import { PromotionCard } from "@/components/loyalty/promotion-card";
import { ClassCard } from "@/components/loyalty/class-card";
import {
  RECOMMEND_WINDOW_DAYS, getPortalHome, loadMessagingBasics, recommendedClasses, verifiedBookingLink,
} from "@/modules/loyalty/portal";
import { plural } from "@/components/member/format";

export const metadata = { title: "My card" };

const H2 = ({ id, children }: { id: string; children: React.ReactNode }) => (
  <h2 id={id} className="mb-3 text-xl font-extrabold uppercase tracking-wide text-brand">{children}</h2>
);

export default async function MemberHome() {
  const ctx = await memberContext();
  const home = await ctx.run((tx) => getPortalHome(tx, ctx.session.memberId, ctx.now));
  if (!home) redirect("/member/signed-out");
  const messaging = await ctx.run((tx) => loadMessagingBasics(tx, ctx.org.id));
  const recs = await recommendedClasses(ctx.db, {
    organizationId: ctx.org.id, memberId: ctx.session.memberId, now: ctx.now, tz: ctx.org.tz,
    brandingScheduleUrl: ctx.org.branding.scheduleUrl, allowedHosts: messaging.allowedLinkHosts, days: RECOMMEND_WINDOW_DAYS,
  });
  const scheduleLink = verifiedBookingLink({ brandingScheduleUrl: ctx.org.branding.scheduleUrl, allowedHosts: messaging.allowedLinkHosts });

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">Hi, {home.member.firstName}</h1>
        <p className="mt-1 text-base text-muted">{ctx.org.name}</p>
      </div>

      {home.account?.status === "suspended" && (
        <Notice tone="warn" title="Your loyalty account is paused">New stamps are not being added right now. Please ask the front desk if you think this is a mistake.</Notice>
      )}

      {home.card && home.account ? (
        <LoyaltyCard card={home.card} programName={home.account.programName} accountCode={home.account.code} orgShortName={ctx.org.branding.shortName} />
      ) : (
        <EmptyState title="You're not enrolled yet"
          action={<Link href={`/enroll/${ctx.org.slug}`} className="inline-flex min-h-12 items-center rounded-xl bg-brand px-5 text-lg font-bold text-white">Join the loyalty program</Link>}>
          Join to start collecting stamps. The program terms explain which classes earn them.
        </EmptyState>
      )}

      {home.rewards.available.length > 0 && (
        <section aria-labelledby="ready-h">
          <H2 id="ready-h">Rewards ready</H2>
          <div className="space-y-3">{home.rewards.available.map((r) => <ReadyReward key={r.id} reward={r} tz={ctx.org.tz} />)}</div>
        </section>
      )}

      {home.enrolled && (
        <section aria-labelledby="att-h">
          <h2 id="att-h" className="sr-only">Your attendance</h2>
          <div className="flex items-center gap-4 rounded-2xl border border-line bg-card p-4">
            <span className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl bg-accent text-accent-ink"><CalendarCheck aria-hidden className="h-7 w-7" /></span>
            <div>
              <p className="text-4xl font-extrabold leading-none tabular-nums">{home.eligibleAttendance}</p>
              <p className="mt-1 text-base font-semibold">eligible {home.eligibleAttendance === 1 ? "class" : "classes"} attended</p>
              <p className="text-base text-muted">Verified check-ins since you joined that earned a stamp.</p>
            </div>
          </div>
        </section>
      )}

      <section aria-labelledby="promo-h">
        <H2 id="promo-h">Current promotions</H2>
        {home.promotions.length === 0 ? (
          <EmptyState title="No promotions right now">When the studio runs bonus-stamp offers, they appear here with their full terms.</EmptyState>
        ) : (
          <ul className="space-y-3">{home.promotions.map((p) => <PromotionCard key={p.id} p={p} tz={ctx.org.tz} />)}</ul>
        )}
      </section>

      <section aria-labelledby="rec-h">
        <H2 id="rec-h">Classes for you</H2>
        {recs.basis.kind === "no_preferences" ? (
          <EmptyState title="Pick your studio to see suggestions"
            action={<Link href="/member/preferences" className="inline-flex min-h-11 items-center rounded-xl border border-line bg-card px-4 font-bold text-brand">Choose a studio</Link>}>
            We suggest classes with open spots at your preferred studio and usual times.
          </EmptyState>
        ) : recs.classes.length === 0 ? (
          <EmptyState title="Nothing matching with open spots"
            action={scheduleLink ? <a href={scheduleLink.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center rounded-xl border border-line bg-card px-4 font-bold text-brand">See the full schedule<span className="sr-only"> (opens in a new tab)</span></a> : undefined}>
            {`No classes with open spots match your usual studio and times in the next ${plural(RECOMMEND_WINDOW_DAYS, "day")}.`}
          </EmptyState>
        ) : (
          <>
            <p className="mb-3 text-base text-muted">
              Open spots in the next {plural(RECOMMEND_WINDOW_DAYS, "day")}{recs.basis.studioName ? ` at ${recs.basis.studioName}` : ""}, at times you usually come. Spots change quickly: the booking page shows live availability.
            </p>
            <ul className="space-y-3">{recs.classes.map((c) => <ClassCard key={c.classId} c={c} tz={ctx.org.tz} />)}</ul>
          </>
        )}
      </section>

      <Card>
        <div className="flex items-start gap-3">
          <MapPin aria-hidden className="mt-1 h-5 w-5 shrink-0 text-brand" />
          <div>
            <p className="font-bold">Preferred studio</p>
            <p className="text-base">{home.member.preferredStudioName ?? "Not set yet"}</p>
            <Link href="/member/preferences" className="mt-1 inline-block min-h-11 py-2 text-base font-bold text-brand underline underline-offset-4">Change studio and message preferences</Link>
          </div>
        </div>
      </Card>
    </div>
  );
}
