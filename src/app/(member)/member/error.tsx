"use client";

import { ErrorState, buttonClass } from "@/components/shared/ui";

/** Friendly failure screen for member pages. Never shows the error message (it may contain internals). */
export default function MemberError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="space-y-4 py-6">
      <ErrorState title="We couldn't load that">Something went wrong on our side. Your stamps and rewards are safe. Please try again.</ErrorState>
      <button type="button" onClick={reset} className={`${buttonClass.primary} w-full`}>Try again</button>
    </div>
  );
}
