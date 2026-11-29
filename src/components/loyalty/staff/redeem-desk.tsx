"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import { Badge, Notice, buttonClass, inputClass } from "@/components/shared/ui";
import { lookupAction, redeemAction } from "@/app/(dashboard)/dashboard/rewards/actions";
import type { DeskLookupState, DeskRedeemState, StudioOption } from "./types";

const STATUS_TONE = { available: "good", redeemed: "neutral", expired: "warn", voided: "bad" } as const;
const STATUS_TEXT: Record<string, string> = {
  available: "Ready to redeem",
  redeemed: "Already redeemed. Do not hand over another item.",
  expired: "Expired. It can no longer be redeemed.",
  voided: "Voided. It can no longer be redeemed.",
};

const idleLookup: DeskLookupState = { kind: "idle" };
const idleRedeem: DeskRedeemState = { kind: "idle" };

/**
 * Front-desk redemption: one box takes a typed short code OR a scanned QR token (keyboard-wedge
 * scanners just type text; a token contains a '.'). Enter looks up (read-only); the big Redeem
 * button commits. The server re-validates everything on Redeem, so this component is only a convenience.
 */
export function RedeemDesk({ studios }: { studios: StudioOption[] }) {
  const [lookup, lookupFormAction, lookingUp] = useActionState(lookupAction, idleLookup);
  const [redeem, redeemFormAction, redeeming] = useActionState(redeemAction, idleRedeem);
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [studioId, setStudioId] = useState(studios[0]?.id ?? "");
  const [submitted, setSubmitted] = useState("");
  const [seen, setSeen] = useState<DeskRedeemState>(idleRedeem);
  const inputRef = useRef<HTMLInputElement>(null);

  // Adjust state while rendering (React's documented pattern): after a successful redemption clear the form for the next member.
  if (redeem !== seen) {
    setSeen(redeem);
    if (redeem.kind === "success") { setValue(""); setNotes(""); }
  }
  useEffect(() => { if (redeem.kind === "success") inputRef.current?.focus(); }, [redeem]);

  const current = value.trim();
  const found = lookup.kind === "found" && lookup.reference === current ? lookup : null;
  const showLookupError = lookup.kind === "error" && submitted === current && current !== "";
  const showRedeemError = redeem.kind === "error" && submitted === current && current !== "";
  const showSuccess = redeem.kind === "success" && current === "";
  const canRedeem = found !== null && found.view.status === "available" && studioId !== "" && !redeeming;

  return (
    <form action={lookupFormAction} onSubmit={() => setSubmitted(current)} className="space-y-5" aria-label="Redeem a reward">
      <div className="space-y-2">
        <label htmlFor="reference" className="block text-xl font-extrabold">1. Scan the QR code or type the short code</label>
        <input
          ref={inputRef}
          id="reference" name="reference" value={value} onChange={(e) => setValue(e.target.value)}
          autoFocus autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={2048}
          aria-describedby="reference-hint"
          className={`${inputClass} min-h-14 font-mono text-xl tracking-wider`}
          placeholder="e.g. K7M2XQ9P  or  scan the member's QR"
        />
        <p id="reference-hint" className="text-sm text-muted">Scanners type the code for you: press Enter (or Look up) afterwards. Nothing is redeemed until you press Redeem.</p>
        <button type="submit" disabled={lookingUp || current === ""} className={`${buttonClass.primary} min-h-12 w-full sm:w-auto`}>
          {lookingUp ? "Looking up…" : "Look up"}
        </button>
      </div>

      {showLookupError && lookup.kind === "error" && <Notice tone="bad" title={lookup.error.title}>{lookup.error.detail}</Notice>}

      {found && (
        <section aria-labelledby="found-title" className="space-y-4 rounded-2xl border-2 border-brand/30 bg-[#f1f5f2] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p id="found-title" className="text-sm font-semibold uppercase tracking-wide text-muted">Reward for</p>
              <p className="text-3xl font-extrabold">{found.view.memberFirstName}</p>
              <p className="mt-1 text-xl font-bold">{found.view.rewardName}</p>
              <p className="text-muted">{found.view.rewardTypeLabel}</p>
            </div>
            <Badge tone={STATUS_TONE[found.view.status as keyof typeof STATUS_TONE] ?? "neutral"}>{found.view.status.toUpperCase()}</Badge>
          </div>
          <dl className="grid gap-x-6 gap-y-1 text-[15px] sm:grid-cols-2">
            <div><dt className="inline font-semibold">Status: </dt><dd className="inline">{STATUS_TEXT[found.view.status] ?? found.view.status}</dd></div>
            <div><dt className="inline font-semibold">Expires: </dt><dd className="inline">{found.view.expiresLabel ?? "Does not expire"}</dd></div>
            <div><dt className="inline font-semibold">Valid at: </dt><dd className="inline">{found.view.studioRestriction ? found.view.studioRestriction.join(", ") : "Every studio"}</dd></div>
            <div><dt className="inline font-semibold">Hand-over: </dt><dd className="inline">{found.view.requiresStaffFulfillment ? "Staff must grant it in Arketa (not automatic)" : "Give the item at the desk"}</dd></div>
          </dl>

          {found.view.status === "available" ? (
            <div className="space-y-3 border-t border-line pt-4">
              <p className="text-xl font-extrabold">2. Confirm and redeem</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="studioId" className="block font-semibold">Studio you are at</label>
                  <select id="studioId" name="studioId" value={studioId} onChange={(e) => setStudioId(e.target.value)} required className={inputClass}>
                    {studios.length === 0 && <option value="">No studios available</option>}
                    {studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <label htmlFor="notes" className="block font-semibold">Notes (optional)</label>
                  <input id="notes" name="notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} className={inputClass} placeholder="e.g. size M" />
                </div>
              </div>
              <button type="submit" formAction={redeemFormAction} disabled={!canRedeem} className={`${buttonClass.accent} min-h-14 w-full text-xl sm:w-auto sm:px-10`}>
                {redeeming ? "Redeeming…" : "Redeem now"}
              </button>
            </div>
          ) : (
            <Notice tone="warn" title="This reward cannot be redeemed">{STATUS_TEXT[found.view.status] ?? "It is not available."}</Notice>
          )}
        </section>
      )}

      {showRedeemError && redeem.kind === "error" && <Notice tone="bad" title={redeem.error.title}>{redeem.error.detail}</Notice>}

      {showSuccess && redeem.kind === "success" && (
        <div className="space-y-3" aria-live="polite">
          <Notice tone="good" title={`Redeemed: ${redeem.rewardName}`}>
            Recorded at {redeem.studioName}. Fulfillment cost to the studio: <strong>{redeem.costLabel}</strong>.
          </Notice>
          {redeem.taskCreated && (
            <Notice tone="warn" title="Staff must grant this in Arketa: it has NOT been delivered automatically">
              A task was created below under “Open fulfillment tasks”. Grant the credit or pass in Arketa, then press “Mark done”.
            </Notice>
          )}
        </div>
      )}
    </form>
  );
}
