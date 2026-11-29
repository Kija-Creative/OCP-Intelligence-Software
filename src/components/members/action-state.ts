/**
 * Result of a server action rendered inline by the form that called it (useActionState).
 * `values` echoes the staff member's own input after a failure so the form can refill it.
 */
export type ActionState = { ok: boolean; message: string; values?: Record<string, string> } | null;
