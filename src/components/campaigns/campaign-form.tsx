"use client";

import { useState, useTransition } from "react";
import { useForm, useWatch, type FieldErrors, type Resolver } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import clsx from "clsx";
import { buttonClass, Field, inputClass, Notice } from "@/components/shared/ui";
import { HOLDOUT_EXPLANATION, newCampaignSchema, OBJECTIVES, WIN_BACK_PRESETS, WIN_BACK_PRESET_IDS, type NewCampaignInput } from "@/modules/campaigns/schemas";
import { createCampaignAction } from "@/app/(dashboard)/dashboard/campaigns/actions";
import type { ActionState } from "./action-types";
import { ResultNotice } from "./flash";

export interface ClassChoice { id: string; label: string; locationName: string; quiet: boolean }
export interface StudioChoice { id: string; name: string }

const optionalNumber = (v: unknown) => (v === "" || v === null || v === undefined ? undefined : Number(v));
const optionalText = (v: unknown) => (v === "" || v === null || v === undefined ? undefined : String(v));

/**
 * Only the fields of the SELECTED objective are validated and submitted, so a stale value typed into a
 * section the person has since switched away from can never block the form with an invisible error.
 */
const resolver: Resolver<NewCampaignInput> = (values, context, options) => {
  const v = { ...values };
  if (v.objective === "win_back") { delete v.targetClassId; delete v.bonusMultiplier; delete v.assumedAttendancePct; }
  else { delete v.winBackTrigger; v.locationIds = []; }
  return zodResolver(newCampaignSchema)(v, context, options);
};

const errMsg = (e: FieldErrors<NewCampaignInput>, k: keyof NewCampaignInput) => (e[k]?.message as string | undefined);

export function CampaignForm({ classes, studios, defaults, programMax, tz, restrictedStudios, classLoadNote }: {
  classes: ClassChoice[];
  studios: StudioChoice[];
  defaults: { classId?: string; bonusMultiplier: number };
  /** Highest stamp multiplier the active loyalty program can honour (null = no active program). */
  programMax: number | null;
  tz: string;
  restrictedStudios: boolean;
  classLoadNote?: string;
}) {
  const [result, setResult] = useState<ActionState | null>(null);
  const [pending, start] = useTransition();
  const form = useForm<NewCampaignInput>({
    resolver,
    defaultValues: {
      name: "", objective: "quiet_class", locationIds: [], channels: ["email"], holdoutPct: 10, targetClassId: defaults.classId,
      bonusMultiplier: defaults.bonusMultiplier, assumedAttendancePct: 10, winBackTrigger: "days_14_30", scheduledAt: "",
    },
  });
  const { register, handleSubmit, control, setValue, setError, formState: { errors } } = form;
  const objective = useWatch({ control, name: "objective" });
  const channels = useWatch({ control, name: "channels" }) ?? [];
  const locationIds = useWatch({ control, name: "locationIds" }) ?? [];

  const toggle = (name: "channels" | "locationIds", value: string, current: string[]) =>
    setValue(name, (current.includes(value) ? current.filter((x) => x !== value) : [...current, value]) as never, { shouldValidate: true, shouldDirty: true });

  const onSubmit = handleSubmit((values) => {
    setResult(null);
    start(async () => {
      const res = await createCampaignAction(values);
      if (res && !res.ok) {
        setResult(res);
        for (const [path, message] of Object.entries(res.fieldErrors ?? {})) if (path !== "_") setError(path as keyof NewCampaignInput, { message });
      }
    });
  });

  const cardRadio = "flex cursor-pointer gap-3 rounded-xl border border-line bg-card p-4 has-[:checked]:border-brand has-[:checked]:ring-2 has-[:checked]:ring-brand has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-6" aria-label="New campaign">
      <Field label="Campaign name" htmlFor="name" hint="Only staff see this. Pick something you will recognise in a list.">
        <input id="name" className={inputClass} autoComplete="off" aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? "name-err" : undefined} {...register("name")} />
        {errors.name && <p id="name-err" role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "name")}</p>}
      </Field>

      <fieldset className="space-y-3">
        <legend className="font-semibold">Objective</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {OBJECTIVES.map((o) => (
            <label key={o.id} className={cardRadio}>
              <input type="radio" value={o.id} disabled={!o.built || o.automatic} className="mt-1 h-5 w-5 accent-[var(--brand)]" {...register("objective")} />
              <span>
                <span className="block font-bold">{o.label} {(!o.built || o.automatic) && <span className="ml-1 rounded-full bg-[#ebe8df] px-2 py-0.5 text-sm font-semibold">{o.automatic ? "Created automatically" : "Not built yet"}</span>}</span>
                <span className="block text-sm text-muted">{o.note}</span>
              </span>
            </label>
          ))}
        </div>
        {errors.objective && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "objective")}</p>}
      </fieldset>

      {objective === "quiet_class" ? (
        <div className="space-y-4 rounded-2xl border border-line bg-card p-5">
          <h2 className="text-lg font-bold uppercase text-brand">Quiet class</h2>
          {classes.length === 0 ? (
            <Notice tone="warn" title="No upcoming classes to choose from">{classLoadNote ?? "Classes appear here once the booking system has synced upcoming classes."}</Notice>
          ) : (
            <Field label="Class to fill" htmlFor="targetClassId" hint="Upcoming scheduled classes. Quieter classes are listed with a marker; you can still choose any class, and the engine will refuse to message for one that is already full or too close to its start.">
              <select id="targetClassId" className={inputClass} aria-invalid={Boolean(errors.targetClassId)} {...register("targetClassId", { setValueAs: optionalText })}>
                <option value="">Choose a class…</option>
                {classes.map((c) => <option key={c.id} value={c.id}>{c.quiet ? "● " : ""}{c.label}</option>)}
              </select>
              {errors.targetClassId && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "targetClassId")}</p>}
            </Field>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Bonus stamp multiplier" htmlFor="bonusMultiplier" hint={programMax === null ? "There is no active loyalty program, so a bonus cannot be offered." : `2 = double stamps for attending. The loyalty program honours at most ${programMax}x.`}>
              <input id="bonusMultiplier" type="number" inputMode="numeric" step={1} min={2} max={programMax ?? 10} className={inputClass} aria-invalid={Boolean(errors.bonusMultiplier)} {...register("bonusMultiplier", { setValueAs: optionalNumber })} />
              {errors.bonusMultiplier && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "bonusMultiplier")}</p>}
            </Field>
            <Field label="Assumed attendance rate (%)" htmlFor="assumedAttendancePct" hint="Only used for the reward-cost ESTIMATE approvers see. It is an assumption, not a prediction.">
              <input id="assumedAttendancePct" type="number" inputMode="numeric" step={1} min={1} max={100} className={inputClass} aria-invalid={Boolean(errors.assumedAttendancePct)} {...register("assumedAttendancePct", { setValueAs: optionalNumber })} />
              {errors.assumedAttendancePct && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "assumedAttendancePct")}</p>}
            </Field>
          </div>
          <p className="text-sm text-muted">The studio is the chosen class&apos;s studio. If you send this campaign, a matching bonus-stamp promotion is opened for that class only; members who booked it keep the bonus even if you later cancel.</p>
        </div>
      ) : (
        <div className="space-y-4 rounded-2xl border border-line bg-card p-5">
          <h2 className="text-lg font-bold uppercase text-brand">Win-back</h2>
          <Field label="Who counts as lapsed" htmlFor="winBackTrigger" hint="Measured from each member's last verified check-in. Members who already have a class booked are always left out.">
            <select id="winBackTrigger" className={inputClass} {...register("winBackTrigger")}>
              {WIN_BACK_PRESET_IDS.map((k) => <option key={k} value={k}>{WIN_BACK_PRESETS[k].label}</option>)}
            </select>
            {errors.winBackTrigger && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "winBackTrigger")}</p>}
          </Field>
          <fieldset>
            <legend className="font-semibold">Studios</legend>
            <p className="text-sm text-muted">{restrictedStudios ? "Leave all unchecked to use every studio you manage." : "Leave all unchecked to include every studio."} Members are invited to a class that matches their usual studio, day and time.</p>
            <div className="mt-2 flex flex-wrap gap-3">
              {studios.map((s) => (
                <label key={s.id} className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line bg-card px-3 py-2">
                  <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={locationIds.includes(s.id)} onChange={() => toggle("locationIds", s.id, locationIds)} />
                  {s.name}
                </label>
              ))}
            </div>
            {errors.locationIds && <p role="alert" className="text-sm font-semibold text-bad">{String(errors.locationIds.message ?? "Choose studios from the list")}</p>}
          </fieldset>
          <p className="text-sm text-muted">Win-back messages offer no bonus stamps: the message invites the member back and they earn the normal stamp for attending.</p>
        </div>
      )}

      <fieldset className="space-y-2">
        <legend className="font-semibold">Channels</legend>
        <p className="text-sm text-muted">Each member is messaged on the first channel they have opted in to, never both.</p>
        <div className="flex flex-wrap gap-3">
          {(["email", "sms"] as const).map((ch) => (
            <label key={ch} className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-xl border border-line bg-card px-3 py-2">
              <input type="checkbox" className="h-5 w-5 accent-[var(--brand)]" checked={channels.includes(ch)} onChange={() => toggle("channels", ch, channels)} />
              {ch === "email" ? "Email" : "SMS"}
            </label>
          ))}
        </div>
        {errors.channels && <p role="alert" className="text-sm font-semibold text-bad">{String(errors.channels.message ?? "Choose at least one channel")}</p>}
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Holdout (%)" htmlFor="holdoutPct" hint="0 to 50. Default 10.">
          <input id="holdoutPct" type="number" inputMode="numeric" step={1} min={0} max={50} className={inputClass} aria-invalid={Boolean(errors.holdoutPct)} aria-describedby="holdout-help" {...register("holdoutPct", { valueAsNumber: true })} />
          {errors.holdoutPct && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "holdoutPct")}</p>}
        </Field>
        <Field label="Start time (optional)" htmlFor="scheduledAt" hint={`In ${tz} time. Leave empty to start as soon as the campaign is approved and queued. Messages never go out during quiet hours.`}>
          <input id="scheduledAt" type="datetime-local" className={inputClass} aria-invalid={Boolean(errors.scheduledAt)} {...register("scheduledAt")} />
          {errors.scheduledAt && <p role="alert" className="text-sm font-semibold text-bad">{errMsg(errors, "scheduledAt")}</p>}
        </Field>
      </div>
      <p id="holdout-help" className="rounded-xl bg-[#e8f1f8] px-4 py-3 text-[15px]"><strong>What is a holdout?</strong> {HOLDOUT_EXPLANATION}</p>

      {result && <ResultNotice result={result} />}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} aria-disabled={pending} className={clsx(buttonClass.primary)}>{pending ? "Creating draft…" : "Create draft campaign"}</button>
        <p className="text-sm text-muted">The campaign is created as a draft. Nothing is sent until it is approved and queued.</p>
      </div>
    </form>
  );
}
