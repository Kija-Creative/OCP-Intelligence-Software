import { Badge, tableClass } from "@/components/shared/ui";
import { RISK_LABELS, RISK_TONE } from "@/modules/reporting/members";
import type { RiskClass, RiskFactor } from "@/modules/retention/scoring";
import { ScrollRegion } from "@/components/shared/scroll-region";

export function RiskBadge({ classification, score }: { classification: RiskClass; score?: number | null }) {
  return (
    <Badge tone={RISK_TONE[classification]} title="Explainable heuristic, not a validated churn prediction">
      {RISK_LABELS[classification]}{score === null || score === undefined ? "" : ` · ${score}`}
    </Badge>
  );
}

/**
 * The score's factor breakdown: what contributed how many points and why. The score is a
 * transparent sum of these rows (credits are negative), so staff can see exactly why a member
 * is flagged instead of trusting an opaque number.
 */
export function RiskFactorTable({ factors, score }: { factors: RiskFactor[]; score: number }) {
  if (factors.length === 0) {
    return <p className="text-muted">No factor breakdown was recorded for this score (members without enough history are not scored on factors).</p>;
  }
  return (
    <ScrollRegion className={tableClass.wrap}>
      <table className={tableClass.table}>
        <caption className="sr-only">Risk score factors and the points each contributes</caption>
        <thead>
          <tr>{["Factor", "Sub-score", "Weight", "Points", "Why"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr>
        </thead>
        <tbody>
          {factors.map((f) => (
            <tr key={f.key}>
              <th scope="row" className={tableClass.td + " font-semibold"}>{f.label}</th>
              <td className={tableClass.td + " tabular-nums"}>{f.subscore}</td>
              <td className={tableClass.td + " tabular-nums"}>{f.weight}</td>
              <td className={tableClass.td + " font-bold tabular-nums"}>{f.points > 0 ? `+${f.points}` : f.points}</td>
              <td className={tableClass.td}>{f.detail}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr><th scope="row" colSpan={3} className={tableClass.td + " text-right font-bold"}>Score (0-100, rounded)</th><td className={tableClass.td + " font-extrabold tabular-nums"}>{score}</td><td className={tableClass.td} /></tr>
        </tfoot>
      </table>
    </ScrollRegion>
  );
}

export const RISK_DISCLAIMER = "This score is an explainable heuristic built from attendance patterns. It has not been validated against real churn outcomes: use it to prioritise a conversation, not as a prediction.";
