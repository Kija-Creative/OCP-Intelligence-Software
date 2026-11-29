"use client";

import { useActionState } from "react";
import { ModeBadge, Notice, buttonClass, inputClass } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";

export interface EnrollFormState {
  status: "idle" | "invalid" | "rate_limited" | "accepted";
  message?: string;
  errors?: { slug?: string; email?: string; phoneLast4?: string; acceptedTerms?: string };
  retryAfterSeconds?: number;
  /** DEMONSTRATION deployments only: the link that WOULD have been emailed. */
  demoLink?: string;
  values?: { email: string };
}

export const INITIAL_ENROLL_STATE: EnrollFormState = { status: "idle" };

type EnrollAction = (prev: EnrollFormState, formData: FormData) => Promise<EnrollFormState>;

function FieldError({ id, text }: { id: string; text?: string }) {
  return text ? <p id={id} className="mt-1 text-base font-semibold text-bad">{text}</p> : null;
}

export function EnrollForm({ slug, action }: { slug: string; action: EnrollAction }) {
  const [state, formAction] = useActionState(action, INITIAL_ENROLL_STATE);
  const e = state.errors ?? {};
  return (
    <div className="space-y-4">
      <form action={formAction} noValidate className="space-y-4" aria-describedby="enroll-help">
        <input type="hidden" name="slug" value={slug} />
        <p id="enroll-help" className="text-base text-muted">
          To protect your account, enter the email address and the last 4 digits of the phone number your studio has on file. We email a secure link to that address: nobody else can open your card with it.
        </p>
        <div>
          <label htmlFor="email" className="block font-semibold">Email address</label>
          <input id="email" name="email" type="email" inputMode="email" autoComplete="email" required defaultValue={state.values?.email}
            aria-invalid={e.email ? true : undefined} aria-describedby={e.email ? "email-err" : undefined} className={inputClass} />
          <FieldError id="email-err" text={e.email} />
        </div>
        <div>
          <label htmlFor="phoneLast4" className="block font-semibold">Last 4 digits of your phone number</label>
          <input id="phoneLast4" name="phoneLast4" type="text" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} autoComplete="off" required
            aria-invalid={e.phoneLast4 ? true : undefined} aria-describedby={e.phoneLast4 ? "phone-err" : undefined} className={`${inputClass} font-mono tracking-[0.4em]`} />
          <FieldError id="phone-err" text={e.phoneLast4} />
        </div>
        <div>
          <label className="flex min-h-11 items-start gap-3 text-base">
            <input name="terms" type="checkbox" required aria-invalid={e.acceptedTerms ? true : undefined} aria-describedby={e.acceptedTerms ? "terms-err" : undefined}
              className="mt-1 h-6 w-6 shrink-0 accent-[var(--brand)]" />
            <span>I agree to the <a href="#terms" className="font-bold text-brand underline underline-offset-4">loyalty program terms</a>.</span>
          </label>
          <FieldError id="terms-err" text={e.acceptedTerms} />
        </div>
        <FieldError id="slug-err" text={e.slug} />
        <SubmitButton pendingLabel="Sending…" className="w-full min-h-14 text-lg">Email me a secure link</SubmitButton>
      </form>

      <div aria-live="polite">
        {state.status === "accepted" && (
          <Notice tone="good" title="Check your email">
            {state.message}
          </Notice>
        )}
        {state.status === "rate_limited" && (
          <Notice tone="warn" title="Too many attempts">
            Please wait about {Math.max(1, Math.ceil((state.retryAfterSeconds ?? 60) / 60))} minute(s) and try again.
          </Notice>
        )}
        {state.status === "invalid" && <Notice tone="bad" title="Please check the form">Fix the highlighted fields and try again.</Notice>}
      </div>

      {state.status === "accepted" && state.demoLink && (
        <div className="space-y-2 rounded-2xl border-2 border-dashed border-warn bg-[#fdf1dc] p-4">
          <p className="flex flex-wrap items-center gap-2 font-extrabold uppercase tracking-wide text-[#6b3d03]"><ModeBadge mode="demo" /> Demo panel</p>
          <p className="text-base">Demonstration only. In a real deployment this link is emailed and never shown on screen. This is the link that <em>would have been</em> emailed:</p>
          <a href={state.demoLink} className={`${buttonClass.accent} w-full`}>Open my card (demo link)</a>
        </div>
      )}
    </div>
  );
}
