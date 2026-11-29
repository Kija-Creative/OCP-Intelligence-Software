import Link from "next/link";
import { redirect } from "next/navigation";
import { memberContext } from "@/lib/context";
import { walletCapabilities } from "@/modules/wallet/capabilities";
import { getPortalHome } from "@/modules/loyalty/portal";
import { EmptyState, ModeBadge, Notice } from "@/components/shared/ui";
import { WalletButtons } from "@/components/wallet/wallet-buttons";
import { PassPreview } from "@/components/wallet/pass-preview";

export const metadata = { title: "Wallet" };

export default async function WalletPage() {
  const ctx = await memberContext();
  const home = await ctx.run((tx) => getPortalHome(tx, ctx.session.memberId, ctx.now));
  if (!home) redirect("/member/signed-out");
  const caps = walletCapabilities();
  const anyLive = caps.apple.available || caps.google.available;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex flex-wrap items-center gap-3 text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">
          Wallet {!anyLive && <ModeBadge mode="preview" />}
        </h1>
        <p className="mt-2 text-base text-muted">Keep your card on your phone&rsquo;s home screen wallet.</p>
      </div>

      <Notice tone={anyLive ? "info" : "warn"} title={anyLive ? "Wallet passes are available" : "Wallet passes are not switched on yet"}>
        {anyLive
          ? "Choose your wallet below. Your card on this app keeps working either way."
          : "Until they are, the card on the Card tab is the working version: show it, or the code on a reward, at the desk."}
      </Notice>

      <WalletButtons apple={caps.apple} google={caps.google} />

      <Link href="/member" className="flex min-h-12 items-center justify-center rounded-xl border-2 border-brand px-4 text-lg font-bold text-brand transition-transform duration-150 hover:bg-[#efece4] active:scale-[0.98]">
        Open my working card
      </Link>

      <section aria-labelledby="preview-h" className="space-y-3">
        <h2 id="preview-h" className="flex flex-wrap items-center gap-2 text-xl font-extrabold uppercase tracking-wide text-brand">How your pass will look <ModeBadge mode="preview" /></h2>
        {home.card && home.account ? (
          <PassPreview
            orgName={ctx.org.name} orgShortName={ctx.org.branding.shortName} memberFirstName={home.member.firstName}
            accountCode={home.account.code} cardNumber={home.card.currentCycle} stamps={home.card.currentCycleStamps} cycleLength={home.card.cycleLength}
            nextRewardText={home.card.next?.text ?? null} termsHref={`/enroll/${ctx.org.slug}#terms`}
            supportEmail={ctx.org.branding.supportEmail}
          />
        ) : (
          <EmptyState title="Join the loyalty program first"
            action={<Link href={`/enroll/${ctx.org.slug}`} className="inline-flex min-h-11 items-center rounded-xl bg-brand px-4 font-bold text-white">Join</Link>}>
            Once you have a loyalty card, a preview of your wallet pass appears here.
          </EmptyState>
        )}
      </section>
    </div>
  );
}
