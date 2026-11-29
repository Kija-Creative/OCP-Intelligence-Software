"use client";

import { buttonClass } from "@/components/shared/ui";

/** Opens the browser print dialog. The report itself carries the print styles; this control is hidden when printing. */
export function PrintButton({ label = "Print this report" }: { label?: string }) {
  return <button type="button" onClick={() => window.print()} className={buttonClass.primary}>{label}</button>;
}
