import { redirect } from "next/navigation";
import { Mail, MessageSquare, ShieldCheck } from "lucide-react";
import { memberContext } from "@/lib/context";
import { Badge, Card, Field, Notice, buttonClass, inputClass } from "@/components/shared/ui";
import { fmtDate } from "@/components/member/format";
import { CONSENT_TEXT_VERSION, consentCopy, getPreferences, type ConsentView } from "@/modules/loyalty/portal";
import { saveConsent, saveStudio } from "./actions";

export const metadata = { title: "Settings" };

const SOURCE: Record<string, string> = { member_portal: "this app", demo_signup: "a demonstration sign-up", booking: "your booking" };

const SAVED: Record<string, string> = {
  "email-opted_in": "Saved. You will get offers by email.",
  "email-opted_out": "Saved. You will not get offers by email.",
  "sms-opted_in": "Saved. You will get offers by text.",
  "sms-opted_out": "Saved. You will not get offers by text.",
  studio: "Saved. Your preferred studio is updated.",
};
const ERRORS: Record<string, string> = {
  no_address: "There is no address on file for that channel, so it cannot be turned on. Ask the front desk to add it.",
  forbidden: "That change was not allowed.",
  studio: "That studio is not available. Please choose another.",
  invalid: "That request was not valid. Please try again.",
  rate: "Too many changes in a short time. Please wait a few minutes.",
};

function ConsentBlock({ channel, copy, view, tz }: { channel: "email" | "sms"; copy: { heading: string; wording: string }; view: ConsentView; tz: string }) {
  const Icon = channel === "email" ? Mail : MessageSquare;
  const tone = view.status === "opted_in" ? "good" : view.status === "opted_out" ? "neutral" : "warn";
  const label = view.status === "opted_in" ? "OPTED IN" : view.status === "opted_out" ? "OPTED OUT" : "NOT SET";
  return (
    <section aria-labelledby={`c-${channel}`} className="rounded-2xl border border-line bg-card p-4">
      <div className="flex items-start gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-[#ebe8df]"><Icon aria-hidden className="h-6 w-6" /></span>
        <div className="min-w-0">
          <h3 id={`c-${channel}`} className="text-xl font-extrabold leading-tight">{copy.heading}</h3>
          <p className="mt-1 flex flex-wrap items-center gap-2"><Badge tone={tone}>{label}</Badge>
            {view.maskedAddress && <span className="text-base text-muted">to {view.maskedAddress}</span>}</p>
        </div>
      </div>
      <blockquote className="mt-3 rounded-lg border-l-4 border-accent bg-[#f3f1ea] px-3 py-2 text-base">{copy.wording}</blockquote>
      {view.updatedAt && (
        <p className="mt-2 text-base text-muted">
          Last changed {fmtDate(view.updatedAt, tz)} from {view.source ? (SOURCE[view.source] ?? view.source) : "the studio"}
          {view.textVersion ? ` (wording ${view.textVersion})` : ""}.
        </p>
      )}
      {!view.hasAddress && <p className="mt-2 text-base font-semibold">No {channel === "email" ? "email address" : "phone number"} is on file, so this cannot be turned on.</p>}
      <form action={saveConsent} className="mt-3 grid gap-2 sm:grid-cols-2">
        <input type="hidden" name="channel" value={channel} />
        <button type="submit" name="status" value="opted_in" disabled={!view.hasAddress || view.status === "opted_in"} className={buttonClass.primary}>
          {view.status === "opted_in" ? "You're opted in" : "Yes, sign me up"}
        </button>
        <button type="submit" name="status" value="opted_out" disabled={view.status === "opted_out"} className={buttonClass.secondary}>
          {view.status === "opted_out" ? "You're opted out" : "No, don't send these"}
        </button>
      </form>
    </section>
  );
}

export default async function PreferencesPage({ searchParams }: { searchParams: Promise<{ saved?: string; error?: string; blocked?: string }> }) {
  const ctx = await memberContext();
  const sp = await searchParams;
  const prefs = await ctx.run((tx) => getPreferences(tx, ctx.session.memberId));
  if (!prefs) redirect("/member/signed-out");
  const copy = consentCopy(ctx.org.name);
  const saved = sp.saved ? SAVED[sp.saved] : undefined;
  const error = sp.error ? ERRORS[sp.error] ?? ERRORS.invalid : undefined;

  return (
    <div className="space-y-6">
      <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">Settings</h1>
      {saved && <Notice tone="good">{saved}</Notice>}
      {sp.blocked && <Notice tone="warn" title="We can't reach that address yet">Messages to it are blocked because of an earlier bounce or complaint. Your choice is saved; ask the front desk to resolve it.</Notice>}
      {error && <Notice tone="bad">{error}</Notice>}

      <section aria-labelledby="msg-h" className="space-y-3">
        <h2 id="msg-h" className="text-xl font-extrabold uppercase tracking-wide text-brand">Messages</h2>
        <p className="flex items-start gap-2 rounded-2xl border border-line bg-card p-4 text-base">
          <ShieldCheck aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-good" />
          <span><span className="font-bold">Service messages are always on.</span> {copy.transactional}</span>
        </p>
        {!ctx.org.promotionalSendingEnabled && (
          <Notice tone="info" title="Offers are not being sent yet">
            This studio has not switched promotional messages on. Your choice below is saved and will be honoured when they are. Nothing is sent without it.
          </Notice>
        )}
        <ConsentBlock channel="email" copy={copy.email} view={prefs.email} tz={ctx.org.tz} />
        <ConsentBlock channel="sms" copy={copy.sms} view={prefs.sms} tz={ctx.org.tz} />
        <p className="text-base text-muted">Your choices are recorded with the date and the wording version ({CONSENT_TEXT_VERSION}).</p>
      </section>

      <section aria-labelledby="studio-h">
        <h2 id="studio-h" className="mb-3 text-xl font-extrabold uppercase tracking-wide text-brand">Preferred studio</h2>
        <Card>
          <form action={saveStudio} className="space-y-3">
            <Field label="Your usual studio" htmlFor="locationId" hint="We use this to suggest classes with open spots near you.">
              <select id="locationId" name="locationId" defaultValue={prefs.preferredStudioId ?? ""} className={inputClass}>
                <option value="">No preference</option>
                {prefs.studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <button type="submit" className={buttonClass.primary}>Save studio</button>
          </form>
        </Card>
      </section>
    </div>
  );
}
