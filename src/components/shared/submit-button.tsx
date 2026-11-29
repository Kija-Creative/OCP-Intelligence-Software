"use client";

import { useFormStatus } from "react-dom";
import clsx from "clsx";
import type { ReactNode } from "react";
import { buttonClass } from "./ui";

/** Submit button with a pending state so double-clicks cannot double-submit. */
export function SubmitButton({ children, pendingLabel = "Working…", variant = "primary", className }: { children: ReactNode; pendingLabel?: string; variant?: keyof typeof buttonClass; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} aria-disabled={pending} className={clsx(buttonClass[variant], className)}>
      {pending ? pendingLabel : children}
    </button>
  );
}
