"use client";

import { useActionState, useState } from "react";
import { SubmitButton } from "@/components/shared/submit-button";
import { Notice, inputClass } from "@/components/shared/ui";
import { updateProgramAction } from "@/app/(dashboard)/dashboard/loyalty/actions";
import { CheckRow, FormField, FormResult, aria, pick, pickMany } from "./form-bits";
import { IDLE_FORM, type StudioOption } from "./types";

export interface ProgramFormProgram {
  name: string; stampsPerClass: number; cycleLength: number; maxStampMultiplier: number; historicalCreditEnabled: boolean; historicalCreditCutoff: string | null;
  eligibility: { membership_types?: string[]; class_type_ids?: string[]; location_ids?: string[]; booking_channels?: string[] };
}

const MEMBERSHIPS = [["unlimited", "Unlimited"], ["class_pack", "Class pack"], ["intro_offer", "Intro offer"], ["drop_in", "Drop-in"], ["other", "Other"]] as const;

/** Program settings. Historical credit is a retroactive award: it requires a cutoff date and shows an explicit warning. */
export function ProgramForm({ program, studios, classTypes, today }: { program: ProgramFormProgram; studios: StudioOption[]; classTypes: StudioOption[]; today: string }) {
  const [state, action] = useActionState(updateProgramAction, IDLE_FORM);
  const e = program.eligibility;
  const initial: Record<string, string | string[]> = {
    name: program.name, stampsPerClass: String(program.stampsPerClass), cycleLength: String(program.cycleLength), maxStampMultiplier: String(program.maxStampMultiplier),
    bookingChannels: (e.booking_channels ?? []).join(", "), historicalCreditCutoff: program.historicalCreditCutoff ?? "",
    ...(program.historicalCreditEnabled ? { historicalCreditEnabled: "on" } : {}),
  };
  const v = pick(state, initial);
  const [hc, setHc] = useState(program.historicalCreditEnabled);
  const memb = pickMany(state, { membershipTypes: e.membership_types ?? [] })("membershipTypes");
  const types = pickMany(state, { classTypeIds: e.class_type_ids ?? [] })("classTypeIds");
  const locs = pickMany(state, { locationIds: e.location_ids ?? [] })("locationIds");
  const f = (name: string, hasHint = false) => ({ id: `program-${name}`, name, ...aria(state, name, `program-${name}`, hasHint) });

  return (
    <form action={action} className="space-y-5" aria-label="Program settings">
      <div className="grid gap-4 md:grid-cols-2">
        <FormField label="Program name" name="name" id="program-name" state={state}>
          <input {...f("name")} defaultValue={v("name")} required minLength={2} maxLength={80} className={inputClass} />
        </FormField>
        <FormField label="Stamps per verified class" name="stampsPerClass" id="program-stampsPerClass" state={state} hint="1 to 10. Only verified check-ins earn stamps.">
          <input {...f("stampsPerClass", true)} type="number" inputMode="numeric" min={1} max={10} step={1} defaultValue={v("stampsPerClass")} required className={inputClass} />
        </FormField>
        <FormField label="Card length (stamps)" name="cycleLength" id="program-cycleLength" state={state} hint="1 to 100. A new card starts when one is full. Changing it moves where future milestones fall; rewards already issued are not changed.">
          <input {...f("cycleLength", true)} type="number" inputMode="numeric" min={1} max={100} step={1} defaultValue={v("cycleLength")} required className={inputClass} />
        </FormField>
        <FormField label="Maximum promotion multiplier" name="maxStampMultiplier" id="program-maxStampMultiplier" state={state} hint="Ceiling for double-stamp promotions (1 to 10). Promotions never stack.">
          <input {...f("maxStampMultiplier", true)} type="number" inputMode="numeric" min={1} max={10} step={1} defaultValue={v("maxStampMultiplier")} required className={inputClass} />
        </FormField>
      </div>

      <fieldset className="space-y-3 rounded-xl border border-line p-4">
        <legend className="px-1 font-semibold">Who earns stamps (leave a group empty for no restriction)</legend>
        <div>
          <p className="text-sm font-semibold text-muted">Membership paid with</p>
          <div className="grid gap-x-6 sm:grid-cols-3">
            {MEMBERSHIPS.map(([val, label]) => <CheckRow key={val} name="membershipTypes" value={val} label={label} defaultChecked={memb.includes(val)} />)}
          </div>
        </div>
        <div>
          <p className="text-sm font-semibold text-muted">Studios</p>
          <div className="grid gap-x-6 sm:grid-cols-3">
            {studios.map((s) => <CheckRow key={s.id} name="locationIds" value={s.id} label={s.name} defaultChecked={locs.includes(s.id)} />)}
          </div>
        </div>
        {classTypes.length > 0 && (
          <div>
            <p className="text-sm font-semibold text-muted">Class types</p>
            <div className="grid max-h-56 gap-x-6 overflow-y-auto sm:grid-cols-2">
              {classTypes.map((c) => <CheckRow key={c.id} name="classTypeIds" value={c.id} label={c.name} defaultChecked={types.includes(c.id)} />)}
            </div>
          </div>
        )}
        <FormField label="Booking channels" name="bookingChannels" id="program-bookingChannels" state={state} hint="Optional, comma separated (for example: app, web). Blank = every channel.">
          <input {...f("bookingChannels", true)} defaultValue={v("bookingChannels")} className={inputClass} maxLength={200} />
        </FormField>
      </fieldset>

      <fieldset className="space-y-3 rounded-xl border border-line p-4">
        <legend className="px-1 font-semibold">Historical credit</legend>
        <label className="flex min-h-11 items-start gap-3 py-1">
          <input type="checkbox" name="historicalCreditEnabled" checked={hc} onChange={(ev) => setHc(ev.target.checked)} className="mt-1 size-5 shrink-0 accent-[var(--brand)]" />
          <span><span className="font-semibold">Credit verified classes attended before enrolment</span>
            <span className="block text-sm text-muted">Off by default: stamps accrue from the day a member enrols.</span></span>
        </label>
        {hc && (
          <>
            <Notice tone="warn" title="This is an administrator-approved retroactive award">
              Turning this on awards stamps (and can issue rewards, with real fulfillment cost) for classes members attended on or after the cutoff date, even though they enrolled later. The change is recorded in the audit log under your name. Check the cutoff carefully: stamps already awarded can only be corrected one entry at a time.
            </Notice>
            <FormField label="Cutoff date (required)" name="historicalCreditCutoff" id="program-historicalCreditCutoff" state={state} hint="Verified check-ins on or after this date can earn stamps. It cannot be in the future.">
              <input {...f("historicalCreditCutoff", true)} type="date" max={today} required defaultValue={v("historicalCreditCutoff")} className={inputClass} />
            </FormField>
          </>
        )}
      </fieldset>

      <Notice tone="info">After you change who earns stamps, or historical credit, check-ins previously ruled ineligible are queued for re-evaluation. Stamps appear when the next loyalty run processes them.</Notice>
      <FormResult state={state} />
      <SubmitButton pendingLabel="Saving…">Save program</SubmitButton>
    </form>
  );
}
