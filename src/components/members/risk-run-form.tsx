"use client";

import { useActionState } from "react";
import { Notice } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";
import { runRiskEvaluationAction } from "@/app/(dashboard)/dashboard/retention/actions";

/** "Run risk evaluation now": recomputes every member's risk snapshot and reports the counts. */
export function RiskRunForm() {
  const [state, action] = useActionState(runRiskEvaluationAction, null);
  return (
    <form action={action} className="space-y-3">
      <SubmitButton pendingLabel="Evaluating… this can take a moment">Run risk evaluation now</SubmitButton>
      {state && <Notice tone={state.ok ? "good" : "bad"}>{state.message}</Notice>}
    </form>
  );
}
