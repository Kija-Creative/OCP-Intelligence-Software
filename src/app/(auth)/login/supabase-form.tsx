"use client";

import { useActionState } from "react";
import { supabaseSignIn, type SignInState } from "@/lib/auth/actions";
import { Field, inputClass, Notice } from "@/components/shared/ui";
import { SubmitButton } from "@/components/shared/submit-button";

export function SupabaseLoginForm() {
  const [state, action] = useActionState<SignInState, FormData>(supabaseSignIn, {});
  return (
    <form action={action} className="space-y-4 rounded-2xl border border-line bg-card p-6 shadow-sm">
      {state.error && <Notice tone="bad">{state.error}</Notice>}
      <Field label="Email" htmlFor="email">
        <input id="email" name="email" type="email" autoComplete="username" required className={inputClass} />
      </Field>
      <Field label="Password" htmlFor="password">
        <input id="password" name="password" type="password" autoComplete="current-password" required className={inputClass} />
      </Field>
      <SubmitButton pendingLabel="Signing in…" className="w-full">Sign in</SubmitButton>
    </form>
  );
}
