import Link from "next/link";
import { ChevronLeft, ChevronRight, Gift, Plus, Minus, Sparkles } from "lucide-react";
import { memberContext } from "@/lib/context";
import { Badge, EmptyState } from "@/components/shared/ui";
import { fmtDateTime, plural } from "@/components/member/format";
import { history, parsePage, type HistoryEntry } from "@/modules/loyalty/portal";

export const metadata = { title: "History" };

function Row({ e, tz }: { e: HistoryEntry; tz: string }) {
  const redemption = e.kind === "redemption";
  const delta = e.stamps ?? 0;
  return (
    <li className="flex items-start gap-3 rounded-2xl border border-line bg-card p-4">
      <span className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl ${redemption ? "bg-brand text-white" : e.kind === "bonus" ? "bg-accent text-accent-ink" : "bg-[#ebe8df] text-ink"}`}>
        {redemption ? <Gift aria-hidden className="h-6 w-6" /> : e.kind === "bonus" ? <Sparkles aria-hidden className="h-6 w-6" /> : delta < 0 ? <Minus aria-hidden className="h-6 w-6" /> : <Plus aria-hidden className="h-6 w-6" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-lg font-extrabold leading-tight">{e.title}</p>
        <p className="text-base text-muted">{fmtDateTime(e.at, tz)}{e.studio ? ` · ${e.studio}` : ""}</p>
        {e.note && <p className="mt-0.5 text-base">{e.note}</p>}
      </div>
      <div className="shrink-0 text-right">
        {redemption ? <Badge tone="neutral">USED</Badge> : (
          <p className={`text-xl font-extrabold tabular-nums ${delta < 0 ? "text-bad" : "text-good"}`}>
            {delta > 0 ? "+" : ""}{delta}
            <span className="block text-base font-semibold text-muted">{Math.abs(delta) === 1 ? "stamp" : "stamps"}</span>
          </p>
        )}
      </div>
    </li>
  );
}

export default async function HistoryPage({ searchParams }: { searchParams: Promise<{ page?: string | string[] }> }) {
  const ctx = await memberContext();
  const requested = parsePage((await searchParams).page);
  const h = await ctx.run((tx) => history(tx, ctx.session.memberId, { page: requested, pageSize: 12 }));
  const link = (p: number) => (p <= 1 ? "/member/history" : `/member/history?page=${p}`);

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-4xl font-extrabold uppercase leading-none tracking-tight text-brand">History</h1>
        <p className="mt-2 text-base text-muted">{h.total === 0 ? "Your stamps and rewards will be listed here." : `${plural(h.total, "entry", "entries")}, newest first.`}</p>
      </div>

      {h.entries.length === 0 ? (
        <EmptyState title="No history yet"
          action={<Link href="/member" className="inline-flex min-h-11 items-center rounded-xl border border-line bg-card px-4 font-bold text-brand">See your card</Link>}>
          Stamps appear after the studio verifies you checked in to a class.
        </EmptyState>
      ) : (
        <ul className="space-y-3">{h.entries.map((e) => <Row key={`${e.kind}:${e.id}`} e={e} tz={ctx.org.tz} />)}</ul>
      )}

      {h.pageCount > 1 && (
        <nav aria-label="History pages" className="flex items-center justify-between gap-3">
          {h.page > 1 ? (
            <Link href={link(h.page - 1)} rel="prev" className="inline-flex min-h-12 items-center gap-1 rounded-xl border border-line bg-card px-4 text-lg font-bold text-brand active:scale-95"><ChevronLeft aria-hidden className="h-5 w-5" />Newer</Link>
          ) : <span />}
          <p className="text-base font-semibold" aria-current="page">Page {h.page} of {h.pageCount}</p>
          {h.page < h.pageCount ? (
            <Link href={link(h.page + 1)} rel="next" className="inline-flex min-h-12 items-center gap-1 rounded-xl border border-line bg-card px-4 text-lg font-bold text-brand active:scale-95">Older<ChevronRight aria-hidden className="h-5 w-5" /></Link>
          ) : <span />}
        </nav>
      )}
    </div>
  );
}
