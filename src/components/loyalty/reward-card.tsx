import Link from "next/link";
import clsx from "clsx";
import { Clock, MapPin, QrCode } from "lucide-react";
import { Badge } from "@/components/shared/ui";
import type { RewardItem } from "@/modules/loyalty/portal";
import { fmtDate } from "@/components/member/format";
import { RewardIcon, rewardTypeLabel } from "./icons";

/** A reward the member can show at the desk, with a large, thumb-friendly button. */
export function ReadyReward({ reward, tz }: { reward: RewardItem; tz: string }) {
  return (
    <article className="rounded-3xl border-2 border-accent bg-card p-4 shadow-sm">
      <div className="flex items-start gap-3">
        <span className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl bg-accent text-accent-ink">
          <RewardIcon type={reward.rewardType} className="h-8 w-8" />
        </span>
        <div className="min-w-0">
          <Badge tone="good">READY TO USE</Badge>
          <h3 className="mt-1 text-2xl font-extrabold leading-tight">{reward.name}</h3>
          <p className="mt-0.5 flex items-center gap-1.5 text-base text-muted">
            <Clock aria-hidden className="h-4 w-4 shrink-0" />
            {reward.expiresAt ? `Use by ${fmtDate(reward.expiresAt, tz)}` : "No expiry date"}
          </p>
        </div>
      </div>
      {reward.requiresStaffFulfillment && (
        <p className="mt-3 text-base text-muted">The front desk adds this to your account in the studio system when you show it.</p>
      )}
      <Link href={`/member/redeem?reward=${reward.id}`}
        className="mt-4 flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl bg-brand text-xl font-extrabold uppercase tracking-wide text-white transition-transform duration-150 hover:bg-brand-2 active:scale-[0.97]">
        <QrCode aria-hidden className="h-6 w-6" />
        Show at the desk
        <span className="sr-only"> ({reward.name})</span>
      </Link>
    </article>
  );
}

const STATUS: Record<RewardItem["status"], { label: string; tone: "good" | "neutral" | "warn" }> = {
  available: { label: "READY TO USE", tone: "good" },
  redeemed: { label: "USED", tone: "neutral" },
  expired: { label: "EXPIRED", tone: "warn" },
  voided: { label: "WITHDRAWN", tone: "warn" },
};

/** Full reward details: dates, where it applies, published terms and the manual code. */
export function RewardDetails({ reward, tz, showButton = false }: { reward: RewardItem; tz: string; showButton?: boolean }) {
  const s = STATUS[reward.status];
  const muted = reward.status !== "available";
  return (
    <article className={clsx("rounded-2xl border bg-card p-4", reward.status === "available" ? "border-accent border-2" : "border-line")}>
      <div className="flex items-start gap-3">
        <span className={clsx("grid h-12 w-12 shrink-0 place-items-center rounded-xl", muted ? "bg-[#ebe8df] text-muted" : "bg-accent text-accent-ink")}>
          <RewardIcon type={reward.rewardType} className="h-7 w-7" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={s.tone}>{s.label}</Badge>
            <span className="text-base text-muted">{rewardTypeLabel(reward.rewardType)} · card {reward.cycleNumber}</span>
          </div>
          <h3 className="mt-1 text-xl font-extrabold leading-tight">{reward.name}</h3>
          {reward.description && <p className="mt-1 text-base">{reward.description}</p>}
        </div>
      </div>

      <dl className="mt-3 space-y-1.5 text-base">
        <div className="flex gap-2"><dt className="font-semibold">Earned</dt><dd>{fmtDate(reward.issuedAt, tz)}</dd></div>
        {reward.status === "redeemed" ? (
          <div className="flex gap-2"><dt className="font-semibold">Used</dt><dd>{reward.redeemedAt ? fmtDate(reward.redeemedAt, tz) : "Recorded by the studio"}{reward.redeemedAtStudio ? ` · ${reward.redeemedAtStudio}` : ""}</dd></div>
        ) : (
          <div className="flex gap-2"><dt className="font-semibold">{reward.status === "available" ? "Use by" : "Expired"}</dt><dd>{reward.expiresAt ? fmtDate(reward.expiresAt, tz) : reward.status === "available" ? "No expiry date" : "Withdrawn by the studio"}</dd></div>
        )}
        <div className="flex items-start gap-2"><dt className="flex items-center gap-1 font-semibold"><MapPin aria-hidden className="h-4 w-4" />Where</dt><dd>{reward.studios === null ? "Any studio" : reward.studios.length ? reward.studios.join(", ") : "Selected studios"}</dd></div>
        {reward.status === "available" && (
          <div className="flex items-center gap-2"><dt className="font-semibold">Code</dt><dd className="font-mono text-lg font-bold tracking-widest">{reward.redemptionCodeDisplay}</dd></div>
        )}
      </dl>

      {reward.terms ? (
        <p className="mt-3 rounded-lg bg-[#f3f1ea] px-3 py-2 text-base"><span className="font-semibold">Terms: </span>{reward.terms}</p>
      ) : (
        <p className="mt-3 text-base text-muted">No extra terms were published for this reward. The loyalty program terms apply.</p>
      )}

      {showButton && reward.status === "available" && (
        <Link href={`/member/redeem?reward=${reward.id}`}
          className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand text-lg font-extrabold uppercase text-white transition-transform duration-150 hover:bg-brand-2 active:scale-[0.97]">
          <QrCode aria-hidden className="h-5 w-5" />Show at the desk
        </Link>
      )}
    </article>
  );
}
