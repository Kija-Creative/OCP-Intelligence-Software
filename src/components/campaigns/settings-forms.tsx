"use client";

import { useState, useTransition, type ReactNode } from "react";
import { Controller, useForm, useWatch, type Control, type FieldValues, type Resolver } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { buttonClass, Field, inputClass, money } from "@/components/shared/ui";
import {
  brandingSchema, budgetExceptionSchema, budgetSchema, costsSchema, messagingSchema, occupancySchema, retentionSchema,
} from "@/modules/settings/schemas";
import {
  saveBrandingAction, saveBudgetAction, saveBudgetExceptionAction, saveCostsAction, saveMessagingAction, saveOccupancyAction, saveRetentionAction,
} from "@/app/(dashboard)/dashboard/settings/actions";
import type { ActionState } from "./action-types";
import { ResultNotice } from "./flash";

type Kind = "text" | "email" | "color" | "time" | "int" | "number" | "cents" | "hours" | "hosts" | "textarea" | "bool";
interface FieldSpec { name: string; label: string; kind: Kind; hint?: string; step?: number; min?: number; max?: number }
interface Group { title?: string; description?: string; fields: FieldSpec[] }

const at = (obj: unknown, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);

/** Comma/space separated list <-> array. Keeps what is being typed until it parses. */
function ListInput({ id, value, onChange, kind, describedBy }: { id: string; value: unknown; onChange: (v: unknown[]) => void; kind: "hours" | "hosts"; describedBy?: string }) {
  const [text, setText] = useState(() => (Array.isArray(value) ? value.join(", ") : ""));
  return (
    <input
      id={id} className={inputClass} value={text} aria-describedby={describedBy} inputMode={kind === "hours" ? "decimal" : "url"} autoComplete="off" spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        const parts = e.target.value.split(/[\s,]+/).filter(Boolean);
        onChange(kind === "hours" ? parts.map(Number) : parts);
      }}
    />
  );
}

/** `= $12.34` helper under a cents field, live as the person types. */
function CentsValue({ control, name }: { control: Control<FieldValues>; name: string }) {
  const v = Number(useWatch({ control, name }));
  return Number.isFinite(v) ? <>= {money(v)}</> : null;
}

function Swatch({ control, name }: { control: Control<FieldValues>; name: string }) {
  const v = String(useWatch({ control, name }) ?? "");
  return <span aria-hidden className="h-11 w-11 shrink-0 rounded-xl border border-line" style={{ background: /^#[0-9a-f]{6}$/i.test(v) ? v : "transparent" }} />;
}

function WeightSum({ control }: { control: Control<FieldValues> }) {
  const w = useWatch({ control, name: ["weights.recency", "weights.cadenceDecline", "weights.absoluteInactivity", "weights.cancellations"] });
  const sum = w.reduce((s: number, x: unknown) => s + (Number(x) || 0), 0);
  const ok = Math.abs(sum - 1) <= 0.0005;
  return <p role="status" className={`font-semibold ${ok ? "text-good" : "text-bad"}`}>Weights add up to {Math.round(sum * 1000) / 1000} {ok ? "(correct)" : "(must be exactly 1)"}</p>;
}

function SectionForm({ resolver, defaults, groups, action, saveLabel, footer, idPrefix }: {
  resolver: Resolver<FieldValues>;
  defaults: FieldValues;
  groups: Group[];
  action: (values: unknown) => Promise<ActionState>;
  saveLabel: string;
  footer?: (control: Control<FieldValues>) => ReactNode;
  idPrefix: string;
}) {
  const [result, setResult] = useState<ActionState | null>(null);
  const [pending, start] = useTransition();
  const form = useForm<FieldValues>({ resolver, defaultValues: defaults });
  const { register, handleSubmit, control, setError, formState: { errors } } = form;

  const onSubmit = handleSubmit((values) => {
    setResult(null);
    start(async () => {
      const res = await action(values);
      setResult(res);
      if (!res.ok) for (const [path, message] of Object.entries(res.fieldErrors ?? {})) if (path !== "_") setError(path, { message });
    });
  });

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-6">
      {groups.map((g, gi) => (
        <fieldset key={g.title ?? gi} className="space-y-3">
          {g.title && <legend className="text-base font-bold text-brand">{g.title}</legend>}
          {g.description && <p className="text-sm text-muted">{g.description}</p>}
          <div className="grid gap-4 sm:grid-cols-2">
            {g.fields.map((f) => {
              const id = `${idPrefix}-${f.name.replace(/\./g, "-")}`;
              const err = at(errors, f.name) as { message?: string } | undefined;
              const common = { id, "aria-invalid": Boolean(err), "aria-describedby": err ? `${id}-err` : undefined };
              let control_: ReactNode;
              if (f.kind === "hours" || f.kind === "hosts") {
                control_ = <Controller control={control} name={f.name} render={({ field }) => <ListInput id={id} value={field.value} onChange={field.onChange} kind={f.kind as "hours" | "hosts"} describedBy={err ? `${id}-err` : undefined} />} />;
              } else if (f.kind === "bool") {
                control_ = <input type="checkbox" className="h-6 w-6 accent-[var(--brand)]" {...common} {...register(f.name)} />;
              } else if (f.kind === "textarea") {
                control_ = <textarea className={`${inputClass} min-h-24`} rows={3} {...common} {...register(f.name)} />;
              } else if (f.kind === "int" || f.kind === "number" || f.kind === "cents") {
                control_ = <input type="number" inputMode={f.kind === "number" ? "decimal" : "numeric"} step={f.step ?? (f.kind === "number" ? "any" : 1)} min={f.min} max={f.max} className={inputClass} {...common} {...register(f.name, { valueAsNumber: true })} />;
              } else if (f.kind === "color") {
                control_ = (
                  <div className="flex items-center gap-2">
                    <input type="text" className={inputClass} spellCheck={false} {...common} {...register(f.name)} />
                    <Swatch control={control} name={f.name} />
                  </div>
                );
              } else {
                control_ = <input type={f.kind === "email" ? "email" : f.kind === "time" ? "time" : "text"} className={inputClass} autoComplete="off" {...common} {...register(f.name)} />;
              }
              return (
                <div key={f.name} className={f.kind === "textarea" || f.kind === "hosts" ? "sm:col-span-2" : undefined}>
                  <Field label={f.label} htmlFor={id} hint={f.kind === "cents" ? undefined : f.hint}>
                    {control_}
                    {f.kind === "cents" && <p className="text-sm text-muted">{f.hint} <CentsValue control={control} name={f.name} /></p>}
                    {err?.message && <p id={`${id}-err`} role="alert" className="text-sm font-semibold text-bad">{err.message}</p>}
                  </Field>
                </div>
              );
            })}
          </div>
        </fieldset>
      ))}
      {footer?.(control)}
      {result && <ResultNotice result={result} />}
      <button type="submit" disabled={pending} aria-disabled={pending} className={buttonClass.primary}>{pending ? "Saving…" : saveLabel}</button>
    </form>
  );
}

const asResolver = (schema: Parameters<typeof zodResolver>[0]) => zodResolver(schema) as unknown as Resolver<FieldValues>;
const brandingResolver = asResolver(brandingSchema);
const retentionResolver = asResolver(retentionSchema);
const occupancyResolver = asResolver(occupancySchema);
const messagingResolver = asResolver(messagingSchema);
const costsResolver = asResolver(costsSchema);
const budgetResolver = asResolver(budgetSchema);
const exceptionResolver = asResolver(budgetExceptionSchema);

export function BrandingForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="brand" resolver={brandingResolver} defaults={defaults} action={saveBrandingAction} saveLabel="Save branding" groups={[
      { title: "Identity", fields: [
        { name: "name", label: "Display name", kind: "text", hint: "Shown in the dashboard and in message footers." },
        { name: "shortName", label: "Short name", kind: "text", hint: "Up to 12 characters, for tight spaces." },
        { name: "supportEmail", label: "Support email", kind: "email", hint: "Where members reply with questions." },
        { name: "logoUrl", label: "Logo", kind: "text", hint: "A file in the app's public/brand folder (for example /brand/ocp-logo.svg) or a full https:// address. Leave empty to show the studio name instead." },
      ] },
      { title: "Links (https only)", description: "Never invent a link: leave a field empty if you do not have the real page. Messages only ever link to a verified https address whose host is on the allowed list under Messaging.", fields: [
        { name: "scheduleUrl", label: "Schedule page", kind: "text", hint: "Used when a class has no booking link of its own." },
        { name: "membershipUrl", label: "Membership page", kind: "text" },
        { name: "termsUrl", label: "Terms page", kind: "text" },
      ] },
      { title: "Colours", fields: [
        { name: "primaryColor", label: "Primary", kind: "color", hint: "Hex such as #1b3a2f." },
        { name: "accentColor", label: "Accent", kind: "color" },
        { name: "inkColor", label: "Text", kind: "color" },
      ] },
    ]} />
  );
}

export function RetentionForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="ret" resolver={retentionResolver} defaults={defaults} action={saveRetentionAction} saveLabel="Save retention settings"
      footer={(control) => <WeightSum control={control} />}
      groups={[
        { title: "Time windows", fields: [
          { name: "recentWindowDays", label: "Recent window (days)", kind: "int", min: 7, max: 120 },
          { name: "baselineWindowDays", label: "Baseline window (days)", kind: "int", min: 7, max: 120, hint: "The window just before the recent one." },
          { name: "minHistoryClasses", label: "Minimum history (classes)", kind: "int", min: 1, hint: "Fewer classes than this = insufficient history." },
          { name: "newMemberDays", label: "New-member period (days)", kind: "int", min: 0 },
        ] },
        { title: "Signal weights", description: "How much each signal counts. They must add up to exactly 1.", fields: [
          { name: "weights.recency", label: "Recency", kind: "number", step: 0.05, min: 0, max: 1 },
          { name: "weights.cadenceDecline", label: "Cadence decline", kind: "number", step: 0.05, min: 0, max: 1 },
          { name: "weights.absoluteInactivity", label: "Inactivity", kind: "number", step: 0.05, min: 0, max: 1 },
          { name: "weights.cancellations", label: "Cancellations", kind: "number", step: 0.05, min: 0, max: 1 },
        ] },
        { title: "Thresholds and shaping", fields: [
          { name: "thresholds.declining", label: "Declining from score", kind: "int", min: 1, max: 100 },
          { name: "thresholds.atRisk", label: "At risk from score", kind: "int", min: 1, max: 100, hint: "Must be higher than the declining threshold." },
          { name: "thresholds.inactiveDays", label: "Inactive after (days)", kind: "int", min: 1 },
          { name: "upcomingBookingCredit", label: "Upcoming-booking credit (points)", kind: "int", min: 0, max: 100, hint: "Subtracted when the member has a class booked." },
          { name: "declineFullAt", label: "Full-decline point (0 to 1)", kind: "number", step: 0.05, min: 0, max: 1, hint: "A drop this large from their own baseline counts as a full decline." },
          { name: "gapRatio.zeroAt", label: "Gap ratio scoring 0", kind: "number", step: 0.5, min: 0 },
          { name: "gapRatio.fullAt", label: "Gap ratio scoring 100", kind: "number", step: 0.5, min: 0, hint: "Must be larger than the zero point." },
        ] },
      ]} />
  );
}

export function OccupancyForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="occ" resolver={occupancyResolver} defaults={defaults} action={saveOccupancyAction} saveLabel="Save occupancy settings" groups={[
      { fields: [
        { name: "lowOccupancyThreshold", label: "Quiet below (0 to 1)", kind: "number", step: 0.05, min: 0, max: 1, hint: "0.60 = a class under 60% reserved is quiet." },
        { name: "targetOccupancy", label: "Stop inviting at (0 to 1)", kind: "number", step: 0.05, min: 0, max: 1, hint: "Cannot be below the quiet threshold." },
        { name: "evaluateHoursBefore", label: "Check classes this many hours before start", kind: "hours", hint: "Comma separated, for example 24, 6." },
        { name: "minNoticeHours", label: "Never message within (hours of start)", kind: "number", step: 0.5, min: 0 },
        { name: "minOpenSpots", label: "Minimum open spots", kind: "int", min: 1 },
        { name: "maxRecipientsPerClass", label: "Maximum invitations per class", kind: "int", min: 1 },
        { name: "bonusMultiplier", label: "Suggested bonus stamp multiplier", kind: "int", min: 2, max: 10, hint: "The default for new quiet-class campaigns." },
      ] },
      { title: "When a spot opens close to class time", description: "A member cancels late or calls in to cancel: the spot is offered to members who might fill it, for bonus stamps. The person who canceled is never invited. Whether a late cancel costs a fee or a credit is set in your booking system, not here.", fields: [
        { name: "freedSpot.enabled", label: "Offer freed spots", kind: "bool", hint: "Drafts an offer when a short-notice cancellation leaves a spot." },
        { name: "freedSpot.maxHoursBeforeStart", label: "Short notice means within (hours of start)", kind: "number", step: 1, min: 1, max: 72 },
        { name: "freedSpot.minNoticeHours", label: "Never invite within (hours of start)", kind: "number", step: 0.5, min: 0, max: 24 },
        { name: "freedSpot.bonusMultiplier", label: "Bonus stamp multiplier", kind: "int", min: 2, max: 10, hint: "2 = double stamps." },
        { name: "freedSpot.waveSize", label: "Invite this many members at a time", kind: "int", min: 1, max: 10, hint: "Only members likely to come: their usual time, or their favorite instructor." },
        { name: "freedSpot.waveMinutes", label: "Wait this long before inviting the next group (minutes)", kind: "number", step: 1, min: 5, max: 120, hint: "If the spot is still open, the next-best group is invited, until it is too late to book. Shortened automatically when little time is left." },
        { name: "freedSpot.autoSend", label: "Send offers without waiting for approval", kind: "bool", hint: "Off by default. A spot that opens this afternoon cannot wait for tomorrow's approval, so when this is on the system approves and queues each offer as it is drafted. Consent, quiet hours, frequency limits and the promotional-sending switch still apply." },
      ] },
    ]} />
  );
}

export function MessagingForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="msg" resolver={messagingResolver} defaults={defaults} action={saveMessagingAction} saveLabel="Save messaging settings" groups={[
      { title: "Quiet hours", description: "Promotional messages are held, not dropped, during this window (organization time).", fields: [
        { name: "quietHours.start", label: "Starts", kind: "time" },
        { name: "quietHours.end", label: "Ends", kind: "time" },
      ] },
      { title: "Frequency", fields: [
        { name: "promotionalMaxPer24h", label: "Max marketing messages per 24 hours", kind: "int", min: 1 },
        { name: "promotionalMaxPer7d", label: "Max marketing messages per 7 days", kind: "int", min: 1 },
        { name: "contactCooldownHours", label: "Cooldown between messages (hours)", kind: "int", min: 0 },
      ] },
      { title: "Links", fields: [
        { name: "allowedLinkHosts", label: "Allowed link hosts", kind: "hosts", hint: "Host names only, comma separated (no https:// or paths). A message link must point at one of these." },
      ] },
      { title: "Business identity in every message", fields: [
        { name: "business.name", label: "Business name", kind: "text" },
        { name: "business.supportEmail", label: "Support email", kind: "email" },
        { name: "business.mailingAddress", label: "Postal address", kind: "textarea", hint: "Required in marketing messages. Use the real registered address before any live send." },
      ] },
    ]} />
  );
}

export function CostsForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="cost" resolver={costsResolver} defaults={defaults} action={saveCostsAction} saveLabel="Save costs" groups={[
      { title: "Per-message delivery cost", description: "Whole cents per message.", fields: [
        { name: "smsUnitCostCents", label: "SMS (cents)", kind: "cents", min: 0 },
        { name: "emailUnitCostCents", label: "Email (cents)", kind: "cents", min: 0 },
      ] },
      { title: "Reward costs", description: "What a reward costs the studio to fulfil, used in liability and campaign cost ESTIMATES. Replace the demonstration values with real figures.", fields: [
        { name: "rewardCosts.gripSocksCostCents", label: "Grip socks cost (cents)", kind: "cents", min: 0 },
        { name: "rewardCosts.gripSocksRetailCents", label: "Grip socks retail value (cents)", kind: "cents", min: 0 },
        { name: "rewardCosts.guestPassOpportunityCents", label: "Guest pass cost (cents)", kind: "cents", min: 0 },
        { name: "rewardCosts.complimentaryClassOpportunityCents", label: "Complimentary class cost (cents)", kind: "cents", min: 0 },
      ] },
      { title: "Class economics", fields: [
        { name: "variableCostPerAttendanceCents", label: "Variable cost per attended class (cents)", kind: "cents", min: 0, hint: "Used for contribution margin." },
      ] },
    ]} />
  );
}

export function BudgetForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="bud" resolver={budgetResolver} defaults={defaults} action={saveBudgetAction} saveLabel="Save this month's budget" groups={[
      { fields: [{ name: "budgetCents", label: "Campaign budget this month (cents)", kind: "cents", min: 0, hint: "Delivery cost plus the estimated bonus-stamp cost of campaigns. Campaigns that would exceed it cannot be queued." }] },
    ]} />
  );
}

export function BudgetExceptionForm({ defaults }: { defaults: FieldValues }) {
  return (
    <SectionForm idPrefix="exc" resolver={exceptionResolver} defaults={defaults} action={saveBudgetExceptionAction} saveLabel="Record approved exception" groups={[
      { fields: [{ name: "exceptionCents", label: "Extra allowance this month (cents)", kind: "cents", min: 0, hint: "Adds to the budget. Recorded with your name as the approver. Enter 0 to withdraw it." }] },
    ]} />
  );
}
