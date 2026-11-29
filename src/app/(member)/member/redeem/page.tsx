import Link from "next/link";
import { z } from "zod";
import { RefreshCw } from "lucide-react";
import { memberContext } from "@/lib/context";
import { EmptyState } from "@/components/shared/ui";
import { QrCode } from "@/components/loyalty/qr-code";
import { RewardIcon } from "@/components/loyalty/icons";
import { fmtDate, fmtTime } from "@/components/member/format";
import { getRedeemPass } from "@/modules/loyalty/portal";

export const metadata = { title: "Show at the desk" };

export default async function RedeemPage({ searchParams }: { searchParams: Promise<{ reward?: string | string[] }> }) {
  const ctx = await memberContext();
  const raw = (await searchParams).reward;
  const id = z.uuid().safeParse(Array.isArray(raw) ? raw[0] : raw);
  // Only the member's OWN, available, unexpired reward can be shown (RLS-run query + explicit member match).
  const pass = id.success
    ? await ctx.run((tx) => getRedeemPass(tx, { memberId: ctx.session.memberId, organizationId: ctx.org.id, issuedRewardId: id.data, now: ctx.now }))
    : null;

  if (!pass) {
    return (
      <div className="space-y-6">
        <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">Show at the desk</h1>
        <EmptyState title="That reward isn't available"
          action={<Link href="/member/rewards" className="inline-flex min-h-12 items-center rounded-xl bg-brand px-5 text-lg font-bold text-white">Back to my rewards</Link>}>
          It may already have been used, it may have expired, or the link may be incomplete.
        </EmptyState>
      </div>
    );
  }

  const { reward } = pass;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">Show at the desk</h1>
        <p className="mt-2 text-base text-muted">Let the front desk scan the code, or read out the short code below.</p>
      </div>

      <section aria-labelledby="reward-h" className="rounded-3xl border-2 border-accent bg-card p-5 text-center shadow-sm">
        <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-accent text-accent-ink"><RewardIcon type={reward.rewardType} className="h-8 w-8" /></span>
        <h2 id="reward-h" className="mt-2 text-3xl font-extrabold leading-tight">{reward.name}</h2>
        <p className="text-base text-muted">{reward.expiresAt ? `Use by ${fmtDate(reward.expiresAt, ctx.org.tz)}` : "No expiry date"}</p>

        <div className="mt-5">
          <QrCode value={pass.token} label={`QR code for ${reward.name}. Staff scan it to redeem the reward.`} size={288} />
          <p className="mt-3 text-base font-semibold">
            QR code valid until {fmtTime(pass.tokenExpiresAt, ctx.org.tz)} ({Math.round(pass.ttlSeconds / 60)} minutes)
          </p>
          <Link href={`/member/redeem?reward=${reward.id}`} prefetch={false}
            className="mt-2 inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border-2 border-brand px-5 text-lg font-bold text-brand transition-transform duration-150 hover:bg-[#efece4] active:scale-95">
            <RefreshCw aria-hidden className="h-5 w-5" />Refresh code
          </Link>
        </div>

        <div className="mt-6 rounded-2xl bg-brand px-3 py-5 text-white">
          <p className="text-base font-bold uppercase tracking-[0.15em] text-white/85">Short code for staff</p>
          <p className="mt-2 whitespace-nowrap font-mono text-4xl font-extrabold leading-none tracking-[0.1em]" aria-label={`Short code: ${reward.redemptionCodeDisplay.split("").join(" ")}`}>
            {reward.redemptionCodeDisplay}
          </p>
          <p className="mt-2 text-base text-white/85">This code does not need a refresh.</p>
        </div>
      </section>

      {reward.requiresStaffFulfillment && (
        <p className="rounded-xl bg-[#f3f1ea] px-4 py-3 text-base">The front desk will add this reward to your account in the studio system after they confirm it.</p>
      )}
      {reward.terms && <p className="text-base"><span className="font-semibold">Terms: </span>{reward.terms}</p>}
      <p className="text-base text-muted">After the desk confirms it, this reward moves to &ldquo;Used&rdquo;. Refresh this page if you need a new QR code.</p>
    </div>
  );
}
