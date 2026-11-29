import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { CheckCircle2, Info } from "lucide-react";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { Badge, ModeBadge } from "@/components/shared/ui";
import { EnrollForm } from "@/components/member/enroll-form";
import { brandVars } from "@/components/member/branding";
import { RewardIcon } from "@/components/loyalty/icons";
import { loadEnrollPage, safeHttpsUrl, type EnrollPageData } from "@/modules/loyalty/portal";
import { plural } from "@/components/member/format";
import { BrandMark } from "@/components/shared/brand-mark";
import { requestSecureLink } from "./actions";

type Props = { params: Promise<{ slug: string }> };

async function load(slug: string): Promise<EnrollPageData | null> {
  await connection(); // organization data is read at request time
  await ensureDemoReady();
  return loadEnrollPage(await getDb(), slug);
}

/** Indexable (public marketing page for the studio), except demonstration tenants, which are never indexed. */
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const data = await load((await params).slug);
  if (!data) return { title: { absolute: "Studio not found" }, robots: { index: false, follow: false } };
  const { org, program } = data;
  const rewards = program?.rewards.map((r) => r.name).slice(0, 3).join(", ");
  return {
    title: { absolute: `${program ? `Join ${program.name}` : "Loyalty program"} · ${org.name}` },
    description: program
      ? `Earn ${plural(program.stampsPerClass, "stamp")} for every class you attend at ${org.name}. Fill a ${program.cycleLength}-stamp card${rewards ? ` and unlock ${rewards}` : ""}.`
      : `Loyalty program of ${org.name}.`,
    robots: org.isDemo ? { index: false, follow: false } : { index: true, follow: true },
  };
}

export default function EnrollPage({ params }: Props) {
  return (
    <Suspense fallback={<main id="main" className="grid min-h-dvh place-items-center bg-paper px-4 text-lg font-semibold text-muted" role="status">Loading…</main>}>
      <EnrollContent params={params} />
    </Suspense>
  );
}

async function EnrollContent({ params }: Props) {
  const { slug } = await params;
  const data = await load(slug);
  if (!data) notFound();
  const { org, program } = data;
  const termsUrl = safeHttpsUrl(org.branding.termsUrl);

  return (
    <div style={brandVars(org.branding)} className="min-h-dvh bg-paper">
      <header className="bg-brand text-white">
        <div className="mx-auto max-w-xl px-4 py-7">
          <p className="flex flex-wrap items-center gap-2 text-base font-bold uppercase tracking-[0.18em] text-white/85">
            <BrandMark branding={org.branding} onDark className="h-9" /> <span>Loyalty</span> {org.isDemo && <ModeBadge mode="demo" />}
          </p>
          <h1 className="mt-2 text-4xl font-extrabold uppercase leading-none tracking-tight sm:text-5xl">
            {program ? `Join ${program.name}` : org.name}
          </h1>
          <p className="mt-3 text-lg text-white/90">
            {program
              ? `Earn ${plural(program.stampsPerClass, "stamp")} for every class you attend, and unlock rewards as your card fills up.`
              : "This studio hasn't opened its loyalty program yet."}
          </p>
        </div>
      </header>

      <main id="main" className="mx-auto max-w-xl space-y-6 px-4 py-6">
        {org.isDemo && (
          <p className="flex items-start gap-2 rounded-xl border-l-4 border-warn bg-[#fdf1dc] px-4 py-3 text-base">
            <Info aria-hidden className="mt-0.5 h-5 w-5 shrink-0" />
            <span><span className="font-bold">Demonstration studio.</span> Every member, class and reward here is synthetic.</span>
          </p>
        )}

        {program ? (
          <>
            <section aria-labelledby="how-h" className="rounded-2xl border border-line bg-card p-5">
              <h2 id="how-h" className="text-xl font-extrabold uppercase tracking-wide text-brand">How it works</h2>
              <ul className="mt-3 space-y-2.5 text-base">
                {[
                  `${plural(program.stampsPerClass, "stamp")} for each class you attend and check in to. ${plural(program.cycleLength, "stamp")} fill one card, then a new card starts automatically.`,
                  "Only check-ins the studio verifies earn stamps. Booking, cancelling or missing a class does not.",
                  program.historicalCreditCutoff
                    ? `The studio also credits classes attended since ${program.historicalCreditCutoff}, as set out in the terms.`
                    : "Stamps start the day you join. Classes before that day do not count.",
                ].map((t) => (
                  <li key={t} className="flex items-start gap-2.5"><CheckCircle2 aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-good" />{t}</li>
                ))}
              </ul>
            </section>

            <section aria-labelledby="rewards-h" className="space-y-3">
              <h2 id="rewards-h" className="text-xl font-extrabold uppercase tracking-wide text-brand">Rewards</h2>
              {program.rewards.length === 0 ? (
                <p className="text-base text-muted">No rewards have been published yet.</p>
              ) : (
                <ul className="space-y-3">
                  {program.rewards.map((r) => (
                    <li key={r.id} className="flex items-start gap-3 rounded-2xl border border-line bg-card p-4">
                      <span className="grid h-12 w-12 shrink-0 place-items-center rounded-xl bg-accent text-accent-ink"><RewardIcon type={r.rewardType} className="h-7 w-7" /></span>
                      <div className="min-w-0">
                        <p className="text-lg font-extrabold leading-tight">{r.name}</p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-2 text-base">
                          <Badge tone="brand">at stamp {r.milestoneStamps}</Badge>
                          <span className="text-muted">{r.repeatEachCycle ? "on every card" : "on your first card"}</span>
                        </p>
                        {r.description && <p className="mt-1 text-base">{r.description}</p>}
                        {r.expirationDays && <p className="text-base text-muted">Use within {plural(r.expirationDays, "day")} of earning it.</p>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="join-h" className="rounded-2xl border-2 border-brand bg-card p-5 shadow-sm">
              <h2 id="join-h" className="mb-3 text-2xl font-extrabold uppercase tracking-wide text-brand">Get your secure link</h2>
              <EnrollForm slug={org.slug} action={requestSecureLink} />
            </section>

            <section id="terms" aria-labelledby="terms-h" className="scroll-mt-4 rounded-2xl border border-line bg-card p-5">
              <h2 id="terms-h" className="text-xl font-extrabold uppercase tracking-wide text-brand">Program terms</h2>
              <div className="mt-2 space-y-3 text-base">
                {program.terms ? <p className="whitespace-pre-line">{program.terms}</p> : <p className="text-muted">The studio has not published additional program terms.</p>}
                {program.eligibility.length > 0 && (
                  <div><p className="font-bold">Who and what qualifies</p><ul className="list-disc pl-5">{program.eligibility.map((x) => <li key={x}>{x}</li>)}</ul></div>
                )}
                {program.rewards.some((r) => r.terms) && (
                  <div><p className="font-bold">Reward terms</p><ul className="list-disc pl-5">{program.rewards.filter((r) => r.terms).map((r) => <li key={r.id}><span className="font-semibold">{r.name}:</span> {r.terms}</li>)}</ul></div>
                )}
                {termsUrl && <p><a href={termsUrl} target="_blank" rel="noopener noreferrer" className="font-bold text-brand underline underline-offset-4">Full studio terms<span className="sr-only"> (opens in a new tab)</span></a></p>}
                <p>Questions? <a href={`mailto:${org.branding.supportEmail}`} className="font-bold text-brand underline underline-offset-4">{org.branding.supportEmail}</a></p>
              </div>
            </section>
          </>
        ) : (
          <p className="rounded-2xl border border-dashed border-line bg-card px-5 py-8 text-center text-lg">
            Please check back soon, or ask the front desk about joining.
          </p>
        )}
      </main>
    </div>
  );
}
