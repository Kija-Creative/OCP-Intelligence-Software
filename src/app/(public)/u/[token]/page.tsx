import { Suspense, type CSSProperties, type ReactNode } from "react";
import type { Metadata } from "next";
import { connection } from "next/server";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { SubmitButton } from "@/components/shared/submit-button";
import { loadUnsubscribeContext, readUnsubscribeToken, type UnsubscribeContext } from "@/modules/notifications/consent";
import { confirmUnsubscribeAction } from "./actions";

export const metadata: Metadata = { title: "Unsubscribe", robots: { index: false, follow: false, nocache: true }, referrer: "no-referrer" };

const CHANNEL_WORDS: Record<string, string> = { email: "emails", sms: "text messages", wallet: "wallet pass notifications", in_app: "in-app messages" };

export default function UnsubscribePage({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <main id="main">
      <Suspense fallback={<Shell title="One moment…"><p role="status" className="text-muted">Checking your link…</p></Shell>}>
        <Content params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

function Shell({ title, children, org }: { title: string; children: ReactNode; org?: Pick<UnsubscribeContext, "organizationName" | "primaryColor"> }) {
  // Organization colour is applied only if it is a plain 6-digit hex value.
  const style = org && /^#[0-9a-f]{6}$/i.test(org.primaryColor) ? ({ "--brand": org.primaryColor } as CSSProperties) : undefined;
  return (
    <div style={style} className="rounded-2xl border border-line bg-card p-6 shadow-sm sm:p-8">
      {org && <p className="text-sm font-bold uppercase tracking-[0.18em] text-muted">{org.organizationName}</p>}
      <h1 className="mt-1 text-3xl font-extrabold uppercase leading-tight tracking-tight text-brand">{title}</h1>
      <div className="mt-4 space-y-4 text-lg">{children}</div>
    </div>
  );
}

async function Content({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection(); // request-time: depends on the link and the database
  const { token } = await params;
  const sp = await searchParams;
  const done = sp.done === "1" || (Array.isArray(sp.done) && sp.done[0] === "1");
  const rateLimited = sp.e === "rate" || (Array.isArray(sp.e) && sp.e[0] === "rate");

  const t = readUnsubscribeToken(token);
  if (!t.ok) {
    return (
      <Shell title={t.reason === "expired" ? "This link has expired" : "This link is not valid"}>
        <p>{t.reason === "expired"
          ? "For your security, unsubscribe links stop working after a while. Please use the unsubscribe link in the most recent message you received from the studio."
          : "The address may have been cut off or changed. Please use the unsubscribe link from the original message."}</p>
        <p className="text-base text-muted">Nothing has been changed. If you keep having trouble, reply to any message from the studio and ask to be removed.</p>
      </Shell>
    );
  }

  await ensureDemoReady();
  const ctx = await loadUnsubscribeContext(await getDb(), t.payload);
  if (!ctx) {
    return (
      <Shell title="We couldn't find this subscription">
        <p>This link no longer matches an active subscription, so there is nothing to change.</p>
      </Shell>
    );
  }
  const what = CHANNEL_WORDS[t.payload.ch] ?? "messages";

  if (done || ctx.alreadyOptedOut) {
    return (
      <Shell title="You're unsubscribed" org={ctx}>
        <p>{done ? "Done." : "You were already unsubscribed."} {ctx.organizationName} will no longer send you promotional {what}.</p>
        <p className="text-base text-muted">You will still receive messages about your bookings and account when they are needed. This does not cancel any membership or class.</p>
        <p className="text-base text-muted">Changed your mind? Contact <a className="font-semibold text-brand underline" href={`mailto:${ctx.supportEmail}`}>{ctx.supportEmail}</a>.</p>
      </Shell>
    );
  }

  return (
    <Shell title={`Unsubscribe from ${what}?`} org={ctx}>
      <p>Stop receiving promotional {what} from <strong>{ctx.organizationName}</strong>, such as class invitations and offers.</p>
      <p className="text-base text-muted">You will still get messages about your bookings and account. This does not cancel any membership or class.</p>
      {rateLimited && <p role="alert" className="rounded-xl border-l-4 border-bad bg-[#fbe6e4] px-4 py-3 text-base font-semibold">Too many attempts from your connection. Please wait a few minutes and try again.</p>}
      {/* A POST, never a GET: email scanners and link previewers open links automatically and must not unsubscribe anyone. */}
      <form action={confirmUnsubscribeAction.bind(null, token)}>
        <SubmitButton pendingLabel="Unsubscribing…" className="w-full sm:w-auto">Yes, unsubscribe me</SubmitButton>
      </form>
      <p className="text-sm text-muted">If you did not mean to open this page, close it: nothing has changed.</p>
    </Shell>
  );
}
