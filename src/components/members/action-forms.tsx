"use client";

import { useActionState, useId } from "react";
import { Field, Notice, inputClass } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";
import { adjustStampsAction, reverseEntryAction, setExclusionAction } from "@/app/(dashboard)/dashboard/members/actions";
import type { ActionState } from "./action-state";

/**
 * Inline forms for the member profile. The server re-checks permission, input and ownership on every
 * submit; these components only collect input and show the result. Inputs are re-mounted after each
 * result (via `key`) so a success clears them and a failure refills what the staff member typed.
 */

function Feedback({ state }: { state: ActionState }) {
  if (!state) return null;
  return <Notice tone={state.ok ? "good" : "bad"}>{state.message}</Notice>;
}

const resultKey = (s: ActionState) => (s ? `${s.ok}:${s.message}` : "initial");
const refill = (s: ActionState, name: string) => (s && !s.ok ? (s.values?.[name] ?? "") : "");

export function ExclusionForm({ memberId, excluded }: { memberId: string; excluded: boolean }) {
  const [state, action] = useActionState(setExclusionAction, null);
  const id = useId();
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="memberId" value={memberId} />
      <input type="hidden" name="excluded" value={excluded ? "false" : "true"} />
      <Field label={excluded ? "Reason for allowing outreach again" : "Reason for excluding"} htmlFor={`${id}-reason`}
        hint="Required. Do not include contact details or health information.">
        <input key={resultKey(state)} id={`${id}-reason`} name="reason" required minLength={3} maxLength={300} autoComplete="off"
          defaultValue={refill(state, "reason")} className={inputClass} />
      </Field>
      <SubmitButton variant={excluded ? "secondary" : "danger"} pendingLabel="Saving…">
        {excluded ? "Allow automated outreach again" : "Exclude from automated outreach"}
      </SubmitButton>
      <Feedback state={state} />
    </form>
  );
}

export function AdjustStampsForm({ memberId }: { memberId: string }) {
  const [state, action] = useActionState(adjustStampsAction, null);
  const id = useId();
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="memberId" value={memberId} />
      <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
        <Field label="Stamps" htmlFor={`${id}-stamps`} hint="Negative removes stamps.">
          <input key={`s-${resultKey(state)}`} id={`${id}-stamps`} name="stamps" type="number" inputMode="numeric" step={1} min={-1000} max={1000} required
            defaultValue={refill(state, "stamps")} className={inputClass} />
        </Field>
        <Field label="Reason" htmlFor={`${id}-reason`} hint="Required. Recorded on the ledger and the audit log.">
          <input key={`r-${resultKey(state)}`} id={`${id}-reason`} name="reason" required minLength={3} maxLength={300} autoComplete="off"
            defaultValue={refill(state, "reason")} className={inputClass} />
        </Field>
      </div>
      <SubmitButton pendingLabel="Posting…">Post adjustment</SubmitButton>
      <Feedback state={state} />
    </form>
  );
}

export function ReverseEntryForm({ memberId, entryId }: { memberId: string; entryId: string }) {
  const [state, action] = useActionState(reverseEntryAction, null);
  const id = useId();
  return (
    <form action={action} className="mt-2 space-y-2">
      <input type="hidden" name="memberId" value={memberId} />
      <input type="hidden" name="entryId" value={entryId} />
      <Field label="Reason for reversing" htmlFor={`${id}-reason`}>
        <input key={resultKey(state)} id={`${id}-reason`} name="reason" required minLength={3} maxLength={300} autoComplete="off"
          defaultValue={refill(state, "reason")} className={inputClass} />
      </Field>
      <SubmitButton variant="secondary" pendingLabel="Reversing…">Reverse this entry</SubmitButton>
      <Feedback state={state} />
    </form>
  );
}
