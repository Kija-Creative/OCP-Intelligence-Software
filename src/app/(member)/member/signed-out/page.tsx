import Link from "next/link";
import { KeyRound, Mail } from "lucide-react";
import { getAuthMode, isDemoData } from "@/config/env";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { getMemberSession } from "@/lib/auth/session";
import { Badge, Card, ModeBadge, Notice } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";
import { demoOrgSlug, listDemoMembers } from "@/modules/loyalty/portal";
import { plural } from "@/components/member/format";
import { demoMemberSignIn } from "../actions";

export const metadata = { title: "Sign in" };

const REASONS: Record<string, { tone: "warn" | "bad"; title: string; text: string }> = {
  expired: { tone: "warn", title: "That link has expired or isn't valid", text: "Secure links only work for a short time. Request a new one below." },
  rate_limited: { tone: "warn", title: "Too many attempts", text: "Please wait a few minutes and open your link again." },
};

export default async function SignedOutPage({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const sp = await searchParams;
  const reason = sp.reason ? REASONS[sp.reason] : undefined;
  const session = await getMemberSession();
  const demoMode = isDemoData() && getAuthMode() === "demo";

  let demoMembers: Awaited<ReturnType<typeof listDemoMembers>> = [];
  let slug: string | null = null;
  if (demoMode) {
    await ensureDemoReady();
    const db = await getDb();
    demoMembers = await listDemoMembers(db, 6);
    slug = await demoOrgSlug(db);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">{session ? "You're signed in" : "Open your card"}</h1>
        <p className="mt-2 text-base text-muted">Your loyalty card opens from a secure link. There is no password to remember.</p>
      </div>

      {reason && <Notice tone={reason.tone} title={reason.title}>{reason.text}</Notice>}

      {session && (
        <Link href="/member" className="flex min-h-14 items-center justify-center rounded-2xl bg-brand text-xl font-extrabold uppercase text-white">Go to my card</Link>
      )}

      <Card title="Get a secure link">
        <ol className="space-y-4 text-base">
          <li className="flex gap-3">
            <Mail aria-hidden className="mt-0.5 h-6 w-6 shrink-0 text-brand" />
            <span>
              <span className="font-bold">Request one yourself.</span> Open your studio&rsquo;s enrollment page, enter the email address and the last 4 digits of the phone number the studio has on file, and we&rsquo;ll email you a link.
              {slug && <> <Link href={`/enroll/${slug}`} className="font-bold text-brand underline underline-offset-4">Go to the enrollment page</Link>.</>}
            </span>
          </li>
          <li className="flex gap-3">
            <KeyRound aria-hidden className="mt-0.5 h-6 w-6 shrink-0 text-brand" />
            <span><span className="font-bold">Or ask the studio.</span> The front desk can send you a secure link. Open it on this phone and your card appears.</span>
          </li>
        </ol>
        <p className="mt-4 text-base text-muted">For your security a link works for a limited time, and anyone who has it can open your card, so please don&rsquo;t forward it.</p>
      </Card>

      {demoMode && (
        <section aria-labelledby="demo-h" className="space-y-3 rounded-2xl border-2 border-dashed border-warn bg-[#fdf1dc] p-4">
          <h2 id="demo-h" className="flex flex-wrap items-center gap-2 text-xl font-extrabold uppercase tracking-wide text-[#6b3d03]">Demo members <ModeBadge mode="demo" /></h2>
          <p className="text-base">Demonstration mode only: pick a made-up member to explore the portal without a link. This list appears only on demonstration deployments, never once real sign-in is configured.</p>
          {demoMembers.length === 0 ? (
            <p className="text-base font-semibold">No enrolled demo members were found.</p>
          ) : (
            <ul className="space-y-2">
              {demoMembers.map((m) => (
                <li key={m.id}>
                  <form action={demoMemberSignIn} className="flex items-center justify-between gap-3 rounded-xl bg-card p-3">
                    <input type="hidden" name="memberId" value={m.id} />
                    <div className="min-w-0">
                      <p className="truncate text-lg font-bold">{m.name}</p>
                      <p className="flex flex-wrap items-center gap-2 text-base text-muted">
                        {plural(m.lifetimeStamps, "stamp")}
                        {m.rewardsReady > 0 && <Badge tone="good">{plural(m.rewardsReady, "reward")} ready</Badge>}
                      </p>
                    </div>
                    <SubmitButton pendingLabel="Opening…">Open card</SubmitButton>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
