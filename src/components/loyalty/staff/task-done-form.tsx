"use client";

import { useActionState } from "react";
import { SubmitButton } from "@/components/shared/submit-button";
import { completeTaskAction } from "@/app/(dashboard)/dashboard/rewards/actions";
import { IDLE_FORM } from "./types";

/** "Mark done" for one fulfillment task: only press after granting the credit in Arketa. */
export function TaskDoneForm({ taskId, label }: { taskId: string; label: string }) {
  const [state, action] = useActionState(completeTaskAction, IDLE_FORM);
  return (
    <form action={action} className="space-y-1">
      <input type="hidden" name="taskId" value={taskId} />
      <SubmitButton variant="secondary" pendingLabel="Saving…" className="w-full sm:w-auto">{label}</SubmitButton>
      {state.status === "error" && <p role="alert" className="text-sm font-semibold text-bad">{state.message}</p>}
    </form>
  );
}
