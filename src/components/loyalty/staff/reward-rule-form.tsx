"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/shared/submit-button";
import { inputClass } from "@/components/shared/ui";
import { saveRewardRuleAction } from "@/app/(dashboard)/dashboard/loyalty/actions";
import { CheckRow, FormField, FormResult, aria, money2, pick, pickMany } from "./form-bits";
import { IDLE_FORM, type StudioOption } from "./types";

export interface RuleFormRule {
  id: string; name: string; description: string | null; rewardType: string; milestoneStamps: number; repeatEachCycle: boolean;
  applicableLocationIds: string[] | null; fulfillmentCostCents: number; retailValueCents: number; expirationDays: number | null;
  inventoryRemaining: number | null; requiresStaffFulfillment: boolean; isActive: boolean;
}

/** Edits one reward rule, or (without `rule`) adds a new one. Re-validated on the server by the same Zod schema. */
export function RewardRuleForm({ rule, studios, cycleLength, rewardTypes, prefix }: {
  rule?: RuleFormRule; studios: StudioOption[]; cycleLength: number; rewardTypes: { value: string; label: string }[]; prefix: string;
}) {
  const [state, action] = useActionState(saveRewardRuleAction, IDLE_FORM);
  const initial: Record<string, string | string[]> = {
    name: rule?.name ?? "", description: rule?.description ?? "", rewardType: rule?.rewardType ?? "merchandise",
    milestoneStamps: rule ? String(rule.milestoneStamps) : "", fulfillmentCost: money2(rule?.fulfillmentCostCents ?? 0), retailValue: money2(rule?.retailValueCents ?? 0),
    expirationDays: rule?.expirationDays != null ? String(rule.expirationDays) : "", inventory: rule?.inventoryRemaining != null ? String(rule.inventoryRemaining) : "",
    ...(rule ? { ...(rule.repeatEachCycle ? { repeatEachCycle: "on" } : {}), ...(rule.requiresStaffFulfillment ? { requiresStaffFulfillment: "on" } : {}), ...(rule.isActive ? { isActive: "on" } : {}) }
      : { repeatEachCycle: "on", isActive: "on" }),
  };
  const v = pick(state, initial);
  const checked = (k: string) => (state.values ?? initial)[k] !== undefined;
  const selectedStudios = pickMany(state, { locationIds: rule?.applicableLocationIds ?? [] })("locationIds");
  const id = (n: string) => `${prefix}-${n}`;
  const f = (name: string, hasHint = false) => ({ id: id(name), name, ...aria(state, name, id(name), hasHint) });

  return (
    <form action={action} className="space-y-4" aria-label={rule ? `Edit ${rule.name}` : "Add a reward"}>
      {rule && <input type="hidden" name="ruleId" value={rule.id} />}
      <div className="grid gap-4 md:grid-cols-2">
        <FormField label="Reward name" name="name" id={id("name")} state={state}>
          <input {...f("name")} defaultValue={v("name")} required minLength={2} maxLength={80} className={inputClass} />
        </FormField>
        <FormField label="Type" name="rewardType" id={id("rewardType")} state={state}>
          <select {...f("rewardType")} defaultValue={v("rewardType")} className={inputClass}>
            {rewardTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </FormField>
        <div className="md:col-span-2">
          <FormField label="Description (shown to members)" name="description" id={id("description")} state={state}>
            <textarea {...f("description")} defaultValue={v("description")} rows={2} maxLength={500} className={inputClass} />
          </FormField>
        </div>
        <FormField label="Earned at stamp number" name="milestoneStamps" id={id("milestoneStamps")} state={state} hint={`1 to ${cycleLength} (the card length).`}>
          <input {...f("milestoneStamps", true)} type="number" inputMode="numeric" min={1} max={cycleLength} step={1} defaultValue={v("milestoneStamps")} required className={inputClass} />
        </FormField>
        <FormField label="Expires after (days)" name="expirationDays" id={id("expirationDays")} state={state} hint="Blank = never expires.">
          <input {...f("expirationDays", true)} type="number" inputMode="numeric" min={1} max={3650} step={1} defaultValue={v("expirationDays")} className={inputClass} />
        </FormField>
        <FormField label="Cost to the studio ($)" name="fulfillmentCost" id={id("fulfillmentCost")} state={state} hint="What it costs to fulfil. Used for liability and cost reports.">
          <input {...f("fulfillmentCost", true)} inputMode="decimal" pattern="\d{1,6}(\.\d{1,2})?" defaultValue={v("fulfillmentCost")} required className={inputClass} />
        </FormField>
        <FormField label="Retail value ($)" name="retailValue" id={id("retailValue")} state={state} hint="Shelf price. Reported separately; never counted as a cost.">
          <input {...f("retailValue", true)} inputMode="decimal" pattern="\d{1,6}(\.\d{1,2})?" defaultValue={v("retailValue")} required className={inputClass} />
        </FormField>
        <FormField label="Stock remaining" name="inventory" id={id("inventory")} state={state} hint="Blank = unlimited. Falls by one each time the reward is issued; no reward is issued at zero.">
          <input {...f("inventory", true)} type="number" inputMode="numeric" min={0} step={1} defaultValue={v("inventory")} className={inputClass} />
        </FormField>
      </div>

      <fieldset className="rounded-xl border border-line p-4">
        <legend className="px-1 font-semibold">Redeemable at</legend>
        <p className="mb-1 text-sm text-muted">Tick studios to restrict this reward to them. Leave all unticked for every studio.</p>
        <div className="grid gap-x-6 sm:grid-cols-2">
          {studios.map((s) => <CheckRow key={s.id} name="locationIds" value={s.id} label={s.name} defaultChecked={selectedStudios.includes(s.id)} />)}
        </div>
      </fieldset>

      <div className="grid gap-x-6 md:grid-cols-3">
        <CheckRow name="repeatEachCycle" label="Repeats on every card" hint="Off = only on the member's first card." defaultChecked={checked("repeatEachCycle")} />
        <CheckRow name="requiresStaffFulfillment" label="Staff grant it in Arketa" hint="Creates a front-desk task. It is never delivered automatically." defaultChecked={checked("requiresStaffFulfillment")} />
        <CheckRow name="isActive" label="Active" hint="Inactive rewards are not issued; ones already issued stay redeemable." defaultChecked={checked("isActive")} />
      </div>

      <FormResult state={state} />
      <SubmitButton pendingLabel="Saving…">{rule ? "Save reward" : "Add reward"}</SubmitButton>
    </form>
  );
}
