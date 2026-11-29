"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/shared/submit-button";
import { Notice, inputClass } from "@/components/shared/ui";
import { createPromotionAction, endPromotionAction } from "@/app/(dashboard)/dashboard/loyalty/actions";
import { CheckRow, FormField, FormResult, aria, pick, pickMany } from "./form-bits";
import { IDLE_FORM, type StudioOption } from "./types";

/** Creates a double-stamp promotion. Published terms are required: members are shown them. */
export function PromotionForm({ studios, classTypes, maxMultiplier, tz }: { studios: StudioOption[]; classTypes: StudioOption[]; maxMultiplier: number; tz: string }) {
  const [state, action] = useActionState(createPromotionAction, IDLE_FORM);
  const v = pick(state, { multiplier: "2", minAction: "reservation_after_start" });
  const types = pickMany(state, { classTypeIds: [] })("classTypeIds");
  const locs = pickMany(state, { locationIds: [] })("locationIds");
  const f = (name: string, hasHint = false) => ({ id: `promo-${name}`, name, ...aria(state, name, `promo-${name}`, hasHint) });
  if (maxMultiplier < 2) {
    return <Notice tone="warn" title="Promotions are switched off">The program&apos;s maximum multiplier is x{maxMultiplier}. Raise it to at least 2 in program settings to run a double-stamp promotion.</Notice>;
  }
  return (
    <form action={action} className="space-y-4" aria-label="New promotion">
      <div className="grid gap-4 md:grid-cols-2">
        <FormField label="Promotion name" name="name" id="promo-name" state={state}>
          <input {...f("name")} defaultValue={v("name")} required minLength={3} maxLength={100} className={inputClass} placeholder="Double stamps on weekday mornings" />
        </FormField>
        <FormField label="Multiplier" name="multiplier" id="promo-multiplier" state={state} hint={`x2 to x${maxMultiplier} (the program ceiling).`}>
          <input {...f("multiplier", true)} type="number" inputMode="numeric" min={2} max={maxMultiplier} step={1} defaultValue={v("multiplier")} required className={inputClass} />
        </FormField>
        <FormField label="Starts" name="startsAt" id="promo-startsAt" state={state} hint={`Time zone: ${tz}.`}>
          <input {...f("startsAt", true)} type="datetime-local" defaultValue={v("startsAt")} required className={inputClass} />
        </FormField>
        <FormField label="Ends" name="endsAt" id="promo-endsAt" state={state} hint={`Time zone: ${tz}.`}>
          <input {...f("endsAt", true)} type="datetime-local" defaultValue={v("endsAt")} required className={inputClass} />
        </FormField>
        <FormField label="Who qualifies" name="minAction" id="promo-minAction" state={state} hint="Default: only bookings made after the promotion starts. “Any booking” also rewards members already booked.">
          <select {...f("minAction", true)} defaultValue={v("minAction")} className={inputClass}>
            <option value="reservation_after_start">Bookings made after it starts</option>
            <option value="any_booking">Any booking in the window</option>
          </select>
        </FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label="Cap per member (bonus stamps)" name="maxBonusPerMember" id="promo-maxBonusPerMember" state={state} hint="Optional.">
            <input {...f("maxBonusPerMember", true)} type="number" inputMode="numeric" min={1} step={1} defaultValue={v("maxBonusPerMember")} className={inputClass} />
          </FormField>
          <FormField label="Total bonus budget (stamps)" name="maxBonusTotal" id="promo-maxBonusTotal" state={state} hint="Optional.">
            <input {...f("maxBonusTotal", true)} type="number" inputMode="numeric" min={1} step={1} defaultValue={v("maxBonusTotal")} className={inputClass} />
          </FormField>
        </div>
      </div>

      <fieldset className="space-y-3 rounded-xl border border-line p-4">
        <legend className="px-1 font-semibold">Which classes (leave a group empty for all)</legend>
        <div>
          <p className="text-sm font-semibold text-muted">Studios</p>
          <div className="grid gap-x-6 sm:grid-cols-3">{studios.map((s) => <CheckRow key={s.id} name="locationIds" value={s.id} label={s.name} defaultChecked={locs.includes(s.id)} />)}</div>
        </div>
        {classTypes.length > 0 && (
          <div>
            <p className="text-sm font-semibold text-muted">Class types</p>
            <div className="grid max-h-56 gap-x-6 overflow-y-auto sm:grid-cols-2">{classTypes.map((c) => <CheckRow key={c.id} name="classTypeIds" value={c.id} label={c.name} defaultChecked={types.includes(c.id)} />)}</div>
          </div>
        )}
      </fieldset>

      <FormField label="Published terms (required)" name="terms" id="promo-terms" state={state} hint="Plain language shown to members. Say who qualifies, which classes, the window, any caps, and that stamps are awarded on verified attendance.">
        <textarea {...f("terms", true)} defaultValue={v("terms")} required minLength={20} maxLength={2000} rows={4} className={inputClass} />
      </FormField>

      <Notice tone="info">Overlapping promotions never stack: the highest multiplier applies. Stamps are only ever awarded for verified check-ins, never for bookings.</Notice>
      <FormResult state={state} />
      <SubmitButton pendingLabel="Creating…">Create promotion</SubmitButton>
    </form>
  );
}

/** End (or cancel) a promotion. Ending only stops NEW enrolments; the UI says so before confirming. */
export function EndPromotionForm({ promotionId, name, notStarted }: { promotionId: string; name: string; notStarted: boolean }) {
  const [state, action] = useActionState(endPromotionAction, IDLE_FORM);
  return (
    <details className="text-[15px]">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold text-bad underline">{notStarted ? "Cancel promotion" : "End promotion"}</summary>
      <form action={action} className="mt-2 max-w-sm space-y-2 rounded-xl border border-line p-3">
        <input type="hidden" name="promotionId" value={promotionId} />
        <p>{notStarted
          ? `“${name}” has not started. Canceling removes it before anyone can enrol.`
          : `Ending “${name}” stops new bookings from being enrolled. Members who are already enrolled keep the terms they booked under and still earn their bonus when they attend.`}</p>
        <FormResult state={state} />
        <SubmitButton variant="danger" pendingLabel="Working…">{notStarted ? "Yes, cancel it" : "Yes, end it"}</SubmitButton>
      </form>
    </details>
  );
}
