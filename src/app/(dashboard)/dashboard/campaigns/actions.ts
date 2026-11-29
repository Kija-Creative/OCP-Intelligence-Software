"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { money } from "@/components/shared/ui";
import { runAction } from "@/components/campaigns/run-action";
import type { ActionState } from "@/components/campaigns/action-types";
import {
  approveCampaignCommand, buildRecipientsCommand, cancelCampaignCommand, createCampaignCommand, pauseCampaignCommand, queueCampaignCommand,
  resumeCampaignCommand, runDeliveryCommand, submitForApprovalCommand,
} from "@/modules/campaigns/commands";
import { explainExclusion } from "@/modules/campaigns/labels";
import { loadSendTarget } from "@/modules/campaigns/send-target";

const idSchema = z.string().uuid();

function refresh(id?: string) {
  revalidatePath("/dashboard/campaigns");
  if (id) revalidatePath(`/dashboard/campaigns/${id}`);
}

/** Creates the campaign as a DRAFT, then sends the browser to its detail page. */
export async function createCampaignAction(values: unknown): Promise<ActionState> {
  let createdId: string | null = null;
  const result = await runAction("campaigns.manage", async (c) => {
    createdId = (await createCampaignCommand(c.db, c.campaign, values)).id;
    return { message: "Draft campaign created." };
  });
  if (result.ok && createdId) {
    refresh();
    redirect(`/dashboard/campaigns/${createdId}`);
  }
  return result;
}

export async function buildRecipientsAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    const id = idSchema.parse(campaignId);
    const p = await buildRecipientsCommand(c.db, c.campaign, id);
    const reasons = Object.entries(p.excludedByReason).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).slice(0, 4).map(([k, n]) => `${n} excluded: ${explainExclusion(k)}`);
    return {
      message: `Recipient list rebuilt: ${p.eligible} eligible, ${p.holdout} held out, ${p.excluded} excluded.`,
      details: [
        `ESTIMATE: delivery ${money(p.estimatedDeliveryCostCents)}, bonus-stamp reward ${money(p.estimatedRewardCostCents)}.`,
        p.estimateNote,
        ...reasons,
      ],
    };
  });
  refresh(campaignId);
  return r;
}

export async function submitForApprovalAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    const out = await submitForApprovalCommand(c.db, c.campaign, idSchema.parse(campaignId));
    return { message: `Submitted for approval with ${out.eligible} eligible recipient(s). An owner or administrator must approve it before anything is queued.` };
  });
  refresh(campaignId);
  return r;
}

export async function approveCampaignAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.approve", async (c) => {
    const out = await approveCampaignCommand(c.db, c.campaign, idSchema.parse(campaignId));
    return { message: `Approved. ${out.eligible} recipient(s) are ready. Nothing has been sent: use “Queue and start” to begin.` };
  });
  refresh(campaignId);
  return r;
}

export async function queueCampaignAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    const id = idSchema.parse(campaignId);
    const out = await queueCampaignCommand(c.db, c.campaign, id);
    const target = await loadSendTarget(c.db, c.session.orgId);
    return {
      message: out.queued === 0 ? "Nothing new was queued (every eligible recipient was already queued)." : `Queued ${out.queued} message(s) and started the campaign.`,
      details: [target.text, "Every message is re-checked just before it is sent (consent, do-not-contact list, frequency, class capacity and notice, verified link)."],
    };
  });
  refresh(campaignId);
  return r;
}

export async function pauseCampaignAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    await pauseCampaignCommand(c.db, c.campaign, idSchema.parse(campaignId));
    return { message: "Paused. No further messages go out until you resume." };
  });
  refresh(campaignId);
  return r;
}

export async function resumeCampaignAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    await resumeCampaignCommand(c.db, c.campaign, idSchema.parse(campaignId));
    return { message: "Resumed. Queued messages are delivered on the next delivery run." };
  });
  refresh(campaignId);
  return r;
}

export async function cancelCampaignAction(campaignId: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    await cancelCampaignCommand(c.db, c.campaign, idSchema.parse(campaignId));
    return {
      message: "Canceled. No NEW messages will be sent and queued ones were suppressed.",
      details: ["Cancelling does not void bonus stamps already promised: members who booked while the promotion was open still receive them after verified attendance."],
    };
  });
  refresh(campaignId);
  return r;
}

export async function runDeliveryAction(campaignId?: string): Promise<ActionState> {
  const r = await runAction("campaigns.manage", async (c) => {
    const out = await runDeliveryCommand(c.db, c.campaign);
    const target = await loadSendTarget(c.db, c.session.orgId);
    const parts = Object.entries(out.dispatched).map(([k, n]) => `${n} ${k}`);
    return {
      message: parts.length ? `Delivery run finished: ${parts.join(", ")}.` : "Delivery run finished: nothing was due.",
      details: [
        target.text,
        ...(out.queuedRemaining > 0 ? [`${out.queuedRemaining} message(s) are still queued for later${out.nextDueAt ? `: the next is due ${out.nextDueAt.toISOString().slice(0, 16).replace("T", " ")} UTC` : ""}. Promotional messages are held out of quiet hours, never dropped.`] : []),
        ...(out.completedCampaigns ? [`${out.completedCampaigns} campaign(s) completed.`] : []),
      ],
    };
  });
  refresh(campaignId);
  return r;
}
