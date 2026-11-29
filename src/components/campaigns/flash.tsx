"use client";

import { createContext, useContext, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import clsx from "clsx";
import { buttonClass, Notice } from "@/components/shared/ui";
import type { ActionState } from "./action-types";

/**
 * Page-level feedback for server actions. The provider stays mounted while the page behind it is
 * re-rendered after a mutation, so the confirmation survives even when the button that caused it
 * disappears (for example "Approve" is gone once the campaign is approved).
 */
const FlashContext = createContext<(s: ActionState | null) => void>(() => undefined);

export function ResultNotice({ result }: { result: ActionState }) {
  return (
    <Notice tone={result.ok ? "good" : "bad"} title={result.message}>
      {result.details && result.details.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-5">{result.details.map((d) => <li key={d}>{d}</li>)}</ul>
      )}
    </Notice>
  );
}

export function FlashProvider({ children }: { children: ReactNode }) {
  const [flash, setFlash] = useState<ActionState | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (flash) ref.current?.scrollIntoView({ block: "nearest" });
  }, [flash]);
  return (
    <FlashContext.Provider value={setFlash}>
      <div ref={ref} aria-live="polite" className={clsx(flash && "mb-4 scroll-mt-4")}>
        {flash && <ResultNotice result={flash} />}
      </div>
      {children}
    </FlashContext.Provider>
  );
}

export function useFlash() {
  return useContext(FlashContext);
}

/** A button that runs a (permission-checked) server action and reports its outcome in the page banner. */
export function ActionButton({
  action, children, pendingLabel = "Working…", variant = "primary", confirm, disabled, title, className,
}: {
  action: () => Promise<ActionState>;
  children: ReactNode;
  pendingLabel?: string;
  variant?: keyof typeof buttonClass;
  /** If set, the browser asks for confirmation first (used for actions that cannot be undone). */
  confirm?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
}) {
  const [pending, start] = useTransition();
  const flash = useFlash();
  return (
    <button
      type="button" title={title} disabled={pending || disabled} aria-disabled={pending || disabled}
      className={clsx(buttonClass[variant], className)}
      onClick={() => {
        if (confirm && !window.confirm(confirm)) return;
        start(async () => {
          flash(null);
          flash(await action());
        });
      }}
    >
      {pending ? pendingLabel : children}
    </button>
  );
}
