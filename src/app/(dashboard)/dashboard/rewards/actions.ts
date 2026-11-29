"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertStaff } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { withActor } from "@/lib/database/actor";
import { rateLimit } from "@/lib/security/rate-limit";
import { formatLocal } from "@/lib/time";
import { money } from "@/components/shared/ui";
import {
  AdminError, REDEEM_ERROR_MESSAGES, REWARD_TYPE_LABELS, completeFulfillmentTask, isUuid, lookupForDesk, parseRedemptionInput, redeemReward,
} from "@/modules/loyalty/admin";
import type { RedeemError } from "@/modules/loyalty/service";
import type { DeskLookupState, DeskRedeemState, FormState } from "@/components/loyalty/staff/types";

const refSchema = z.string().max(2048);

const errorState = (code: RedeemError | "empty" | "slow_down") => {
  if (code === "empty") return { title: "Enter a code", detail: "Type the member's short code or scan their QR code." };
  if (code === "slow_down") return { title: "Too many look-ups", detail: "Please wait a moment before trying again." };
  return REDEEM_ERROR_MESSAGES[code];
};

/** Step 1: read-only look-up. Changes nothing. */
export async function lookupAction(_prev: DeskLookupState, formData: FormData): Promise<DeskLookupState> {
  const session = await assertStaff("rewards.redeem");
  const raw = refSchema.safeParse(formData.get("reference"));
  const ref = raw.success ? parseRedemptionInput(raw.data) : null;
  if (!ref) return { kind: "error", error: errorState("empty") };
  // Codes are short: throttle guessing per staff member (a speed bump, see rate-limit.ts).
  if (!rateLimit(`desk-lookup:${session.userId}`, 60, 60_000).allowed) return { kind: "error", error: errorState("slow_down") };

  const db = await getDb();
  const res = await lookupForDesk(db, { kind: "staff", userId: session.userId }, { organizationId: session.orgId, ref });
  if (!res.ok) return { kind: "error", error: errorState(res.error) };
  const tz = (await db.query<{ timezone: string }>("select timezone from organization_settings where organization_id = $1", [session.orgId])).rows[0]?.timezone ?? "America/Chicago";
  const r = res.lookup.reward;
  return {
    kind: "found",
    reference: raw.success ? raw.data.trim() : "",
    view: {
      memberFirstName: r.memberFirstName,
      rewardName: r.rewardName,
      rewardTypeLabel: REWARD_TYPE_LABELS[r.rewardType as keyof typeof REWARD_TYPE_LABELS] ?? r.rewardType,
      status: r.expiresAt && r.expiresAt <= new Date() && r.status === "available" ? "expired" : r.status,
      expiresLabel: r.expiresAt ? formatLocal(r.expiresAt, tz, { year: "numeric", hour: undefined, minute: undefined }) : null,
      requiresStaffFulfillment: r.requiresStaffFulfillment,
      studioRestriction: res.lookup.studioRestriction ? res.lookup.studioRestriction.map((s) => s.name) : null,
    },
  };
}

const redeemSchema = z.object({
  reference: z.string().max(2048),
  studioId: z.string().refine(isUuid, "Choose a studio"),
  notes: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().trim().max(500).optional()),
});

/** Step 2: the one audited, race-safe redemption. Re-validates everything: the look-up result is never trusted. */
export async function redeemAction(_prev: DeskRedeemState, formData: FormData): Promise<DeskRedeemState> {
  const session = await assertStaff("rewards.redeem");
  const parsed = redeemSchema.safeParse({ reference: formData.get("reference") ?? "", studioId: formData.get("studioId") ?? "", notes: formData.get("notes") ?? undefined });
  const ref = parsed.success ? parseRedemptionInput(parsed.data.reference) : null;
  if (!parsed.success || !ref) return { kind: "error", error: parsed.success ? errorState("empty") : { title: "Choose a studio", detail: "Select the studio you are redeeming at." } };
  const { studioId, notes } = parsed.data;

  const db = await getDb();
  const actor = { kind: "staff", userId: session.userId } as const;
  // The studio must be one of THIS staff member's studios (all active studios for owners/administrators).
  const studios = await withActor(db, actor, async (tx) =>
    (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active and id = $2", [session.orgId, studioId])).rows);
  const studio = studios[0];
  if (!studio || (session.locationIds.length > 0 && !session.locationIds.includes(studioId))) return { kind: "error", error: errorState("forbidden") };

  const res = await redeemReward(db, actor, { organizationId: session.orgId, locationId: studioId, notes, ...ref });
  if (!res.ok) return { kind: "error", error: errorState(res.error) };
  revalidatePath("/dashboard/rewards");
  return { kind: "success", rewardName: res.rewardName, studioName: studio.name, costLabel: money(res.fulfillmentCostCents), taskCreated: res.fulfillmentTaskId !== null };
}

const taskSchema = z.object({ taskId: z.string().refine(isUuid, "Invalid task") });

/** Marks a fulfillment task done (after staff granted the credit in Arketa). */
export async function completeTaskAction(_prev: FormState, formData: FormData): Promise<FormState> {
  const session = await assertStaff("rewards.redeem");
  const parsed = taskSchema.safeParse({ taskId: formData.get("taskId") });
  if (!parsed.success) return { status: "error", message: "That task could not be found." };
  const db = await getDb();
  const actor = { kind: "staff", userId: session.userId } as const;
  try {
    await withActor(db, actor, (tx) => completeFulfillmentTask(tx, actor, { organizationId: session.orgId, taskId: parsed.data.taskId, locationIds: session.locationIds }));
  } catch (e) {
    if (e instanceof AdminError) return { status: "error", message: e.message };
    if ((e as { code?: string }).code === "42501") return { status: "error", message: "You are not permitted to complete this task." };
    throw e;
  }
  revalidatePath("/dashboard/rewards");
  return { status: "ok", message: "Marked done." };
}
