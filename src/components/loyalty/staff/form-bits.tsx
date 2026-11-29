import type { ReactNode } from "react";
import { Notice } from "@/components/shared/ui";
import type { FormState } from "./types";

/** Result banner shown above a form's buttons. */
export function FormResult({ state }: { state: FormState }) {
  if (state.status === "idle" || !state.message) return null;
  return <Notice tone={state.status === "ok" ? "good" : "bad"}>{state.message}</Notice>;
}

/** Value to show for a field: the submitted echo after a failed save, else the stored value. */
export function pick(state: FormState, initial: Record<string, string | string[]>) {
  const src = state.values ?? initial;
  return (k: string): string => {
    const v = src[k];
    return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
  };
}

export function pickMany(state: FormState, initial: Record<string, string[]>) {
  const src = state.values ?? initial;
  return (k: string): string[] => {
    const v = src[k];
    return Array.isArray(v) ? v : v ? [v] : [];
  };
}

/** `id` must be unique on the page (several forms can share field names); `name` is the submitted field. */
export function FormField({ label, name, id, state, hint, children }: { label: string; name: string; id: string; state: FormState; hint?: ReactNode; children: ReactNode }) {
  const err = state.fieldErrors?.[name];
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block font-semibold">{label}</label>
      {children}
      {hint && <p id={`${id}-hint`} className="text-sm text-muted">{hint}</p>}
      {err && <p id={`${id}-err`} role="alert" className="text-sm font-semibold text-bad">{err}</p>}
    </div>
  );
}

/** aria wiring for an input rendered inside FormField. */
export const aria = (state: FormState, name: string, id: string, hasHint: boolean) => ({
  "aria-invalid": state.fieldErrors?.[name] ? (true as const) : undefined,
  "aria-describedby": [hasHint ? `${id}-hint` : null, state.fieldErrors?.[name] ? `${id}-err` : null].filter(Boolean).join(" ") || undefined,
});

export function CheckRow({ name, value, label, defaultChecked, hint }: { name: string; value?: string; label: string; defaultChecked: boolean; hint?: string }) {
  return (
    <label className="flex min-h-11 items-start gap-3 py-1">
      <input type="checkbox" name={name} value={value ?? "on"} defaultChecked={defaultChecked} className="mt-1 size-5 shrink-0 accent-[var(--brand)]" />
      <span><span className="font-semibold">{label}</span>{hint && <span className="block text-sm text-muted">{hint}</span>}</span>
    </label>
  );
}

export const money2 = (cents: number) => (cents / 100).toFixed(2);
