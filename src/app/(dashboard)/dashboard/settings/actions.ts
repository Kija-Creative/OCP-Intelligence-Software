"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/components/campaigns/run-action";
import type { ActionState } from "@/components/campaigns/action-types";
import {
  setBudgetException, setMonthlyBudget, setPromotionalSending, updateSettingsSection, type SectionResult,
} from "@/modules/settings/service";
import { money } from "@/components/shared/ui";

const describe = (r: SectionResult, what: string) => ({
  message: r.changed ? `${what} saved.` : `${what}: nothing changed.`,
  details: r.changed ? [`Changed: ${r.changedPaths.join(", ")}.`, ...(r.version ? [`Configuration version is now ${r.version}; earlier results stay interpretable against the version that produced them.`] : [])] : undefined,
});

function section(permission: "settings.manage", name: "branding" | "retention" | "occupancy" | "messaging" | "costs", what: string) {
  return async (values: unknown): Promise<ActionState> => {
    const r = await runAction(permission, async (c) => describe(await updateSettingsSection(c.db, c.settings, name, values), what));
    revalidatePath("/dashboard/settings");
    if (r.ok) revalidatePath("/dashboard", "layout"); // branding/names show in the shell
    return r;
  };
}

export async function saveBrandingAction(values: unknown): Promise<ActionState> { return section("settings.manage", "branding", "Branding")(values); }
export async function saveRetentionAction(values: unknown): Promise<ActionState> { return section("settings.manage", "retention", "Retention settings")(values); }
export async function saveOccupancyAction(values: unknown): Promise<ActionState> { return section("settings.manage", "occupancy", "Occupancy settings")(values); }
export async function saveMessagingAction(values: unknown): Promise<ActionState> { return section("settings.manage", "messaging", "Messaging settings")(values); }
export async function saveCostsAction(values: unknown): Promise<ActionState> { return section("settings.manage", "costs", "Costs")(values); }

export async function saveBudgetAction(values: unknown): Promise<ActionState> {
  const r = await runAction("settings.manage", async (c) => {
    const out = await setMonthlyBudget(c.db, c.settings, values);
    return { message: `Campaign budget for ${out.month.slice(0, 7)} set to ${money(out.budgetCents)}.` };
  });
  revalidatePath("/dashboard/settings");
  revalidatePath("/dashboard/campaigns");
  return r;
}

export async function saveBudgetExceptionAction(values: unknown): Promise<ActionState> {
  const r = await runAction("campaigns.approve", async (c) => {
    const out = await setBudgetException(c.db, c.settings, values);
    return { message: out.exceptionCents > 0 ? `Exception of ${money(out.exceptionCents)} approved for ${out.month.slice(0, 7)} and recorded under your name.` : "The budget exception was withdrawn." };
  });
  revalidatePath("/dashboard/settings");
  revalidatePath("/dashboard/campaigns");
  return r;
}

/** OWNER only. The switch lets real marketing messages out through LIVE providers; mock providers ignore it. */
export async function setPromotionalSendingAction(enabled: boolean): Promise<ActionState> {
  const r = await runAction("org.manage", async (c) => {
    const out = await setPromotionalSending(c.db, c.settings, { enabled: z.boolean().parse(enabled) });
    return {
      message: !out.changed ? `Promotional sending was already ${out.enabled ? "on" : "off"}.` : `Promotional sending is now ${out.enabled ? "ON" : "OFF"}.`,
      details: out.enabled && out.changed ? ["This only affects LIVE providers. Messages through a MOCK provider are never delivered to anyone."] : undefined,
    };
  });
  revalidatePath("/dashboard/settings");
  revalidatePath("/dashboard/campaigns");
  return r;
}
