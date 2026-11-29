import { QrCode } from "@/components/loyalty/qr-code";

/**
 * PREVIEW ONLY. A drawing of how the loyalty pass will look inside a phone wallet. It is not a wallet
 * pass: it is not signed, cannot be added to any wallet and its code is not meant to be scanned from
 * a screenshot of this page. The browser card on /member is the working fallback. The label below is
 * part of the component so it can never be rendered without it.
 */
export interface PassPreviewProps {
  orgName: string;
  orgShortName: string;
  memberFirstName: string;
  /** Public account code (also encoded in the pass barcode). Not a secret. */
  accountCode: string;
  cardNumber: number;
  stamps: number;
  cycleLength: number;
  nextRewardText: string | null;
  termsHref: string;
  supportEmail: string;
}

export function PassPreview(p: PassPreviewProps) {
  const dots = p.cycleLength <= 12;
  return (
    <figure aria-labelledby="pass-preview-caption" className="mx-auto w-full max-w-sm">
      <div className="mb-2 rounded-xl border-2 border-warn bg-[#fdf1dc] px-3 py-2 text-center text-base font-extrabold uppercase tracking-wide text-[#6b3d03]">
        Preview: not a real wallet pass
      </div>
      <div className="overflow-hidden rounded-3xl bg-brand text-white shadow-xl ring-1 ring-black/10">
        <div className="flex items-start justify-between gap-3 p-4">
          <div className="min-w-0">
            <p className="truncate text-xl font-extrabold uppercase leading-none tracking-tight">{p.orgShortName}</p>
            <p className="mt-1 truncate text-base text-white/85">{p.orgName}</p>
          </div>
          <div className="text-right">
            <p className="text-base font-semibold uppercase tracking-wide text-white/80">Stamps</p>
            <p className="text-3xl font-extrabold leading-none tabular-nums">{p.stamps}<span className="text-lg text-white/80"> / {p.cycleLength}</span></p>
          </div>
        </div>

        {dots && (
          <ol aria-label={`${p.stamps} of ${p.cycleLength} stamps`} className="flex flex-wrap gap-1.5 px-4">
            {Array.from({ length: p.cycleLength }, (_, i) => (
              <li key={i} className={i < p.stamps ? "h-5 w-5 rounded-full bg-accent" : "h-5 w-5 rounded-full border-2 border-dashed border-white/55"}>
                <span className="sr-only">{i < p.stamps ? "earned" : "to earn"}</span>
              </li>
            ))}
          </ol>
        )}

        <dl className="grid grid-cols-2 gap-x-3 gap-y-3 p-4 text-base">
          <div><dt className="font-semibold uppercase tracking-wide text-white/80">Member</dt><dd className="font-bold">{p.memberFirstName}</dd></div>
          <div><dt className="font-semibold uppercase tracking-wide text-white/80">Card</dt><dd className="font-bold">#{p.cardNumber}</dd></div>
          <div className="col-span-2"><dt className="font-semibold uppercase tracking-wide text-white/80">Next reward</dt><dd className="font-bold">{p.nextRewardText ?? "Keep collecting stamps"}</dd></div>
          <div className="col-span-2"><dt className="font-semibold uppercase tracking-wide text-white/80">Member ID</dt><dd className="font-mono text-lg font-bold tracking-wider">{p.accountCode}</dd></div>
        </dl>

        <div className="bg-white px-4 py-4 text-ink">
          <QrCode value={p.accountCode} label={`Preview barcode for member ID ${p.accountCode}. This is a preview, not a working pass.`} size={176} />
          <p className="mt-2 text-center font-mono text-base font-bold tracking-widest">{p.accountCode}</p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-white/20 px-4 py-3 text-base">
          <a href={p.termsHref} className="font-semibold underline underline-offset-4">Program terms</a>
          <a href={`mailto:${p.supportEmail}`} className="font-semibold underline underline-offset-4">Support</a>
        </div>
      </div>
      <figcaption id="pass-preview-caption" className="mt-2 text-base text-muted">
        A drawing of how your pass will look. It is not saved to any wallet and does not work at the desk. Your working card is on the Card tab.
      </figcaption>
    </figure>
  );
}
