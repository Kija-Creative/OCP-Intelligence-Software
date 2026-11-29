import clsx from "clsx";
import { Gift, Sparkles, X } from "lucide-react";
import type { MilestoneView, StampCardView, StampSlot } from "@/modules/loyalty/portal";
import { RewardIcon, StampMark } from "./icons";

/**
 * The member's loyalty card. Pure server component, CSS-only motion.
 *
 * Every state is distinguished by SHAPE and TEXT as well as colour:
 *   stamp earned      filled circle with a stamp mark        "Stamp earned"
 *   reward ready      pulsing white hexagon with a gift      "Reward ready"
 *   reward ahead      dashed rounded square, outline gift    "Reward ahead"
 *   still to earn     dashed circle with its number          "Still to earn"
 * Reward milestones are also listed in words below the grid.
 */
const HEX = "[clip-path:polygon(50%_0%,93%_25%,93%_75%,50%_100%,7%_75%,7%_25%)]";

function Slot({ slot, index }: { slot: StampSlot; index: number }) {
  const cell = "relative grid aspect-square w-full place-items-center";
  const sr = <span className="sr-only">{slot.label}</span>;
  switch (slot.state) {
    case "earned":
      return (
        <li className={cell}>
          <span className="stamp-pop grid h-full w-full place-items-center rounded-full bg-accent text-accent-ink ring-2 ring-white/80" style={{ animationDelay: `${index * 45}ms` }}>
            <StampMark className="h-3/5 w-3/5" />
          </span>
          {sr}
        </li>
      );
    case "reward_ready":
      return (
        <li className={cell}>
          <span aria-hidden className="absolute inset-[-3px] animate-ping rounded-full bg-accent/60 [animation-duration:2.2s]" />
          <span className={clsx("relative grid h-full w-full place-items-center bg-white text-brand", HEX)}>
            <RewardIcon type={slot.rewardType} className="h-1/2 w-1/2" />
          </span>
          {sr}
        </li>
      );
    case "reward_used":
      return (
        <li className={cell}>
          <span className={clsx("grid h-full w-full place-items-center bg-white/25 text-white/85", HEX)}>
            <RewardIcon type={slot.rewardType} className="h-1/2 w-1/2" />
          </span>
          {sr}
        </li>
      );
    case "reward_closed":
      return (
        <li className={cell}>
          <span className={clsx("grid h-full w-full place-items-center bg-white/15 text-white/70", HEX)}>
            <X aria-hidden className="h-1/2 w-1/2" />
          </span>
          {sr}
        </li>
      );
    case "milestone_ahead":
      return (
        <li className={cell}>
          <span className="grid h-full w-full place-items-center rounded-xl border-2 border-dashed border-white/85 text-white">
            <RewardIcon type={slot.rewardType} className="h-1/2 w-1/2" />
          </span>
          {sr}
        </li>
      );
    default:
      return (
        <li className={cell}>
          <span aria-hidden className="grid h-full w-full place-items-center rounded-full border-2 border-dashed border-white/45 text-lg font-bold text-white/75">{slot.position}</span>
          {sr}
        </li>
      );
  }
}

function Glyph({ kind }: { kind: "earned" | "ready" | "ahead" | "todo" }) {
  const base = "grid h-7 w-7 shrink-0 place-items-center";
  if (kind === "earned") return <span aria-hidden className={clsx(base, "rounded-full bg-accent text-accent-ink")}><StampMark className="h-4 w-4" /></span>;
  if (kind === "ready") return <span aria-hidden className={clsx(base, "bg-white text-brand", HEX)}><Gift className="h-3.5 w-3.5" /></span>;
  if (kind === "ahead") return <span aria-hidden className={clsx(base, "rounded-md border-2 border-dashed border-white/85 text-white")}><Gift className="h-3.5 w-3.5" /></span>;
  return <span aria-hidden className={clsx(base, "rounded-full border-2 border-dashed border-white/45")} />;
}

const milestoneTone: Record<MilestoneView["state"], string> = {
  ready: "bg-white text-brand",
  used: "bg-white/15 text-white",
  closed: "bg-white/10 text-white/80",
  ahead: "bg-white/10 text-white",
  pending: "bg-white/10 text-white",
};

export function LoyaltyCard({ card, programName, accountCode, orgShortName }: { card: StampCardView; programName: string; accountCode: string; orgShortName: string }) {
  const cols = card.cycleLength <= 5 ? card.cycleLength : card.cycleLength <= 10 ? 5 : card.cycleLength <= 12 ? 6 : 7;
  const pctDone = Math.round((card.next?.fraction ?? 0) * 100);
  return (
    <section aria-labelledby="card-title" className="relative overflow-hidden rounded-3xl bg-brand p-5 text-white shadow-lg"
      style={{ backgroundImage: "radial-gradient(circle at 105% -10%, color-mix(in srgb, var(--accent) 38%, transparent), transparent 55%)" }}>
      <style>{`@keyframes ocp-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}.ocp-grow{transform-origin:left center;animation:ocp-grow 900ms cubic-bezier(.2,.8,.2,1) both}@media (prefers-reduced-motion:reduce){.ocp-grow{animation:none}}`}</style>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-base font-bold uppercase tracking-[0.1em] text-white/80">{orgShortName} · {programName}</p>
          <h2 id="card-title" className="mt-1 text-4xl font-extrabold uppercase leading-none tracking-tight">Card {card.currentCycle}</h2>
        </div>
        <div className="text-right">
          <p className="text-base font-semibold uppercase tracking-wide text-white/80">Card number</p>
          <p className="mt-0.5 rounded-lg bg-white/15 px-2.5 py-1 font-mono text-base font-bold tracking-wider">{accountCode}</p>
        </div>
      </div>

      <p className="mt-4 flex items-baseline gap-2">
        <span className="text-6xl font-extrabold leading-none tabular-nums">{card.currentCycleStamps}</span>
        <span className="text-2xl font-bold text-white/80">/ {card.cycleLength}</span>
        <span className="text-base font-semibold text-white/85">stamps this card</span>
      </p>

      {card.justCompleted && (
        <p className="mt-3 flex items-center gap-2 rounded-xl bg-white/15 px-3 py-2 font-semibold">
          <Sparkles aria-hidden className="h-5 w-5 shrink-0 text-accent" />
          Card {card.completedCycles} is complete. A fresh card has started.
        </p>
      )}

      <ol aria-label={`Stamps on card ${card.currentCycle}`} className="mt-4 grid gap-2.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {card.slots.map((s, i) => <Slot key={s.position} slot={s} index={i} />)}
      </ol>

      {card.next ? (
        <div className="mt-5">
          <p className="text-xl font-extrabold leading-tight">{card.next.text}</p>
          <div role="progressbar" aria-label="Progress to your next reward" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pctDone} className="mt-2 h-4 overflow-hidden rounded-full bg-white/20">
            <div className="ocp-grow h-full rounded-full bg-accent" style={{ width: `${pctDone}%` }} />
          </div>
        </div>
      ) : (
        <p className="mt-5 text-lg font-bold">No further rewards are set up on this card yet.</p>
      )}

      {card.milestones.length > 0 && (
        <ul aria-label="Rewards on this card" className="mt-5 space-y-2">
          {card.milestones.map((m) => (
            <li key={m.ruleId} className={clsx("flex items-center gap-3 rounded-xl px-3 py-2.5", milestoneTone[m.state])}>
              <RewardIcon type={m.rewardType} className="h-6 w-6 shrink-0" />
              <div className="min-w-0">
                <p className="font-bold leading-tight">Stamp {m.position}: {m.name}</p>
                <p className="text-base leading-tight opacity-90">{m.text}</p>
              </div>
            </li>
          ))}
        </ul>
      )}

      <ul aria-label="Card key" className="mt-5 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-white/25 pt-4 text-base font-semibold">
        <li className="flex items-center gap-2"><Glyph kind="earned" />Stamp earned</li>
        <li className="flex items-center gap-2"><Glyph kind="ready" />Reward ready</li>
        <li className="flex items-center gap-2"><Glyph kind="ahead" />Reward ahead</li>
        <li className="flex items-center gap-2"><Glyph kind="todo" />Still to earn</li>
      </ul>

      <dl className="mt-4 grid grid-cols-2 gap-3 text-white">
        <div className="rounded-xl bg-white/10 px-3 py-2"><dt className="text-base font-semibold uppercase tracking-wide text-white/80">Lifetime stamps</dt><dd className="text-2xl font-extrabold tabular-nums">{card.lifetimeStamps}</dd></div>
        <div className="rounded-xl bg-white/10 px-3 py-2"><dt className="text-base font-semibold uppercase tracking-wide text-white/80">Cards completed</dt><dd className="text-2xl font-extrabold tabular-nums">{card.completedCycles}</dd></div>
      </dl>
    </section>
  );
}
