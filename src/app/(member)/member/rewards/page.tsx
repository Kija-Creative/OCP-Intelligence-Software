import Link from "next/link";
import { memberContext } from "@/lib/context";
import { EmptyState } from "@/components/shared/ui";
import { RewardDetails } from "@/components/loyalty/reward-card";
import { getPortalHome } from "@/modules/loyalty/portal";
import { redirect } from "next/navigation";

export const metadata = { title: "Rewards" };

function Section({ id, title, count, children }: { id: string; title: string; count: number; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="mb-3 flex items-baseline gap-2 text-xl font-extrabold uppercase tracking-wide text-brand">
        {title}<span className="text-base font-bold text-muted">({count})</span>
      </h2>
      {children}
    </section>
  );
}

export default async function RewardsPage() {
  const ctx = await memberContext();
  const home = await ctx.run((tx) => getPortalHome(tx, ctx.session.memberId, ctx.now));
  if (!home) redirect("/member/signed-out");
  const { available, redeemed, expired } = home.rewards;
  const none = available.length + redeemed.length + expired.length === 0;
  const next = home.card?.next;

  return (
    <div className="space-y-8">
      <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">Rewards</h1>

      {none && (
        <EmptyState title="No rewards yet"
          action={<Link href="/member" className="inline-flex min-h-11 items-center rounded-xl border border-line bg-card px-4 font-bold text-brand">See your card</Link>}>
          {home.enrolled ? (next ? `${next.text}.` : "Rewards you earn will appear here.") : "Join the loyalty program to start earning rewards."}
        </EmptyState>
      )}

      {!none && (
        <>
          <Section id="avail-h" title="Ready to use" count={available.length}>
            {available.length === 0 ? (
              <EmptyState title="Nothing ready right now">{next ? `${next.text}.` : "Keep collecting stamps to unlock the next reward."}</EmptyState>
            ) : (
              <div className="space-y-3">{available.map((r) => <RewardDetails key={r.id} reward={r} tz={ctx.org.tz} showButton />)}</div>
            )}
          </Section>
          <Section id="used-h" title="Used" count={redeemed.length}>
            {redeemed.length === 0 ? <EmptyState title="No rewards used yet" /> : <div className="space-y-3">{redeemed.map((r) => <RewardDetails key={r.id} reward={r} tz={ctx.org.tz} />)}</div>}
          </Section>
          <Section id="exp-h" title="Expired" count={expired.length}>
            {expired.length === 0 ? <EmptyState title="Nothing has expired" /> : <div className="space-y-3">{expired.map((r) => <RewardDetails key={r.id} reward={r} tz={ctx.org.tz} />)}</div>}
          </Section>
        </>
      )}

      {home.account?.programTerms && (
        <section aria-labelledby="terms-h" className="rounded-2xl border border-line bg-card p-4">
          <h2 id="terms-h" className="text-lg font-extrabold uppercase tracking-wide text-brand">Loyalty program terms</h2>
          <p className="mt-1 whitespace-pre-line text-base">{home.account.programTerms}</p>
        </section>
      )}
    </div>
  );
}
