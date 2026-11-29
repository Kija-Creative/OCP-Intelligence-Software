import Link from "next/link";
import { staffContext } from "@/lib/context";
import { Card, EmptyState, Notice, PageHeader } from "@/components/shared/ui";

export const metadata = { title: "Referrals" };

export default async function ReferralsPage() {
  await staffContext("reports.view");
  return (
    <>
      <PageHeader title="Referrals" subtitle="Friend-refers-friend tracking and rewards." />
      <div className="space-y-6">
        <EmptyState title="The referral engine is not built yet (planned Phase E)">
          Nothing is tracked and no figures are shown here, because inventing referral numbers would be worse than showing none. This page will fill in once referrals are recorded.
        </EmptyState>
        <Card title="What exists today">
          <ul className="list-disc space-y-1 pl-5 text-[15px]">
            <li>No referral links, referral codes or referred-member records exist.</li>
            <li>The “evaluate referrals” scheduled job is registered but does no work: it reports <strong>SKIPPED</strong> on the <Link className="font-semibold text-brand underline" href="/dashboard/automations">Automations</Link> page.</li>
            <li>The “Referral” campaign objective is listed on the new-campaign form but disabled.</li>
          </ul>
        </Card>
        <Card title="Planned, not built">
          <ul className="list-disc space-y-1 pl-5 text-[15px]">
            <li>Shareable referral links tied to a member.</li>
            <li>Matching a new member back to their referrer using verified studio records.</li>
            <li>Referrer and friend rewards through the same stamp ledger as other rewards, with abuse checks.</li>
            <li>Per-campaign results compared against a holdout, like every other campaign.</li>
          </ul>
        </Card>
        <Notice tone="info" title="Nothing here is a commitment to a design">These are intentions for a later phase, listed so the gap is visible. They are not implemented and have no status or numbers.</Notice>
      </div>
    </>
  );
}
