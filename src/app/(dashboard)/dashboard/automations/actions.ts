"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/components/campaigns/run-action";
import type { ActionState } from "@/components/campaigns/action-types";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { retryDeadJob, runSchedulerNow } from "@/modules/settings/automation";

/**
 * Enqueues THIS organization's recurring jobs for the current time bucket and runs the due ones
 * (only this organization's: other tenants' jobs are never claimed). Jobs that report `skipped`
 * are listed as skipped, never counted as work done.
 */
export async function runSchedulerAction(): Promise<ActionState> {
  const r = await runAction("settings.manage", async (c) => {
    const rep = await runSchedulerNow(c.db, c.settings, { handlers: JOB_HANDLERS });
    const notable = rep.results.filter((x) => x.status !== "succeeded").map((x) => `${x.type.replace(/_/g, " ")}: ${x.status === "retry" ? "failed, will retry" : "dead letter"}`);
    return {
      message: rep.ran === 0
        ? `Nothing was due. ${rep.scheduled} new job(s) were scheduled for this time slot.`
        : `Scheduler ran ${rep.ran} job(s): ${rep.succeeded} finished, ${rep.retried} will retry, ${rep.dead} dead. ${rep.scheduled} new job(s) were scheduled.`,
      details: [
        ...(rep.skipped.length ? [`${rep.skipped.length} job(s) were SKIPPED and did no work: ${rep.skipped.map((s) => `${s.jobType.replace(/_/g, " ")} (${s.reason})`).join("; ")}`] : []),
        ...notable,
      ],
    };
  });
  revalidatePath("/dashboard/automations");
  return r;
}

export async function retryJobAction(jobId: string): Promise<ActionState> {
  const r = await runAction("settings.manage", async (c) => {
    const out = await retryDeadJob(c.db, c.settings, z.string().uuid().parse(jobId));
    return { message: out.retried ? "The job was put back in the queue with a fresh set of attempts. It runs on the next scheduler tick, or use “Run scheduler now”." : "That job is no longer failed, so nothing changed." };
  });
  revalidatePath("/dashboard/automations");
  return r;
}
