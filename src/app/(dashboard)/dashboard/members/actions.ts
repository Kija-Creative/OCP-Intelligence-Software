"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/lib/database";
import { assertStaff } from "@/lib/auth/session";
import { PermissionError } from "@/lib/auth/permissions";
import { logger } from "@/lib/logging/logger";
import { LoyaltyError } from "@/modules/loyalty/service";
import type { ActionState } from "@/components/members/action-state";
import {
  adjustMemberStamps, adjustmentInput, describeAdminError, exclusionInput, firstIssue, MemberAdminError, reverseMemberLedgerEntry, reversalInput, setMemberExclusion,
} from "@/modules/reporting/members";

/**
 * Staff actions on a member. Each one: asserts the permission server-side first, validates every
 * input with Zod, runs the change through the module (row-level security + audit record) and
 * returns a message for the form to show. Nothing here trusts hidden form fields: the member and
 * ledger entry are re-checked against the signed-in staff member's organization.
 */

const field = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return typeof v === "string" ? v : "";
};

function failure(e: unknown, fd: FormData, keys: string[]): ActionState {
  const values = Object.fromEntries(keys.map((k) => [k, field(fd, k)]));
  if (e instanceof PermissionError) return { ok: false, message: "You do not have permission to do that.", values };
  if (!(e instanceof MemberAdminError) && !(e instanceof LoyaltyError)) {
    // Unexpected: log the error class and database code only (never row values), show staff a safe message.
    logger.error("member action failed", { name: e instanceof Error ? e.name : "unknown", code: (e as { code?: string })?.code });
  }
  return { ok: false, message: describeAdminError(e), values };
}

/** Exclude or re-include a member in automated outreach (administrative; never deletes data). */
export async function setExclusionAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const staff = await assertStaff("campaigns.manage");
    await assertStaff("members.view");
    const parsed = exclusionInput.safeParse({ memberId: field(formData, "memberId"), excluded: field(formData, "excluded"), reason: field(formData, "reason") });
    if (!parsed.success) return { ok: false, message: firstIssue(parsed.error), values: { reason: field(formData, "reason") } };
    const res = await setMemberExclusion(await getDb(), { organizationId: staff.orgId, staffUserId: staff.userId, ...parsed.data });
    revalidatePath(`/dashboard/members/${parsed.data.memberId}`);
    revalidatePath("/dashboard/members");
    return { ok: true, message: res.excluded ? "Member excluded from automated outreach." : "Member is eligible for automated outreach again." };
  } catch (e) {
    return failure(e, formData, ["reason"]);
  }
}

/** Add or remove stamps with a required reason (append-only ledger entry). */
export async function adjustStampsAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const staff = await assertStaff("loyalty.adjust");
    await assertStaff("members.view");
    const parsed = adjustmentInput.safeParse({ memberId: field(formData, "memberId"), stamps: field(formData, "stamps"), reason: field(formData, "reason") });
    if (!parsed.success) return { ok: false, message: firstIssue(parsed.error), values: { stamps: field(formData, "stamps"), reason: field(formData, "reason") } };
    const res = await adjustMemberStamps(await getDb(), {
      organizationId: staff.orgId, staffUserId: staff.userId, memberId: parsed.data.memberId, stampsDelta: parsed.data.stamps, reason: parsed.data.reason,
    });
    revalidatePath(`/dashboard/members/${parsed.data.memberId}`);
    revalidatePath("/dashboard/members");
    const extra = res.rewardsIssued ? ` ${res.rewardsIssued} reward(s) issued.` : res.rewardsVoided ? ` ${res.rewardsVoided} unearned reward(s) voided.` : "";
    return { ok: true, message: `Adjustment recorded. Lifetime stamps are now ${res.lifetime}.${extra}` };
  } catch (e) {
    return failure(e, formData, ["stamps", "reason"]);
  }
}

/** Reverse one ledger entry with a compensating entry (a given entry can be reversed once). */
export async function reverseEntryAction(_prev: ActionState, formData: FormData): Promise<ActionState> {
  try {
    const staff = await assertStaff("loyalty.adjust");
    await assertStaff("members.view");
    const parsed = reversalInput.safeParse({ memberId: field(formData, "memberId"), entryId: field(formData, "entryId"), reason: field(formData, "reason") });
    if (!parsed.success) return { ok: false, message: firstIssue(parsed.error), values: { reason: field(formData, "reason") } };
    const res = await reverseMemberLedgerEntry(await getDb(), { organizationId: staff.orgId, staffUserId: staff.userId, ...parsed.data });
    revalidatePath(`/dashboard/members/${parsed.data.memberId}`);
    revalidatePath("/dashboard/members");
    return { ok: true, message: `Entry reversed. Lifetime stamps are now ${res.lifetime}.${res.rewardsVoided ? ` ${res.rewardsVoided} unearned reward(s) voided.` : ""}` };
  } catch (e) {
    return failure(e, formData, ["reason"]);
  }
}
