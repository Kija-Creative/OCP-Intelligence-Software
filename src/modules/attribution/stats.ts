/**
 * Treatment-vs-holdout lift statistics. Pure functions.
 *
 * With RANDOMLY assigned holdouts, the difference in outcome rates between treated and
 * untreated eligible members estimates the campaign's causal effect. Without randomisation
 * (or with tiny groups) a difference is only a correlation: the result carries a
 * `reliability` flag and wording so reports never present it as guaranteed revenue.
 */

export interface LiftInput {
  nTreatment: number;
  convertedTreatment: number;
  nHoldout: number;
  convertedHoldout: number;
}

export type Reliability = "no_holdout" | "insufficient_sample" | "not_significant" | "significant";

export interface LiftResult {
  rateTreatment: number;
  rateHoldout: number;
  /** Absolute lift in conversion rate (percentage points / 100). */
  lift: number;
  /** 95% confidence interval for the absolute lift (normal approximation). */
  ciLow: number;
  ciHigh: number;
  /** Lift x treated members: extra converters attributable to the campaign (may be negative). */
  incrementalConversions: number;
  reliability: Reliability;
}

const Z95 = 1.96;
export const MIN_GROUP_SIZE = 30;

export function liftStats(i: LiftInput): LiftResult {
  const rT = i.nTreatment > 0 ? i.convertedTreatment / i.nTreatment : 0;
  const rH = i.nHoldout > 0 ? i.convertedHoldout / i.nHoldout : 0;
  if (i.nHoldout === 0) {
    return { rateTreatment: rT, rateHoldout: 0, lift: 0, ciLow: 0, ciHigh: 0, incrementalConversions: 0, reliability: "no_holdout" };
  }
  const lift = rT - rH;
  const se = Math.sqrt((rT * (1 - rT)) / Math.max(1, i.nTreatment) + (rH * (1 - rH)) / Math.max(1, i.nHoldout));
  const ciLow = lift - Z95 * se;
  const ciHigh = lift + Z95 * se;
  const reliability: Reliability = Math.min(i.nTreatment, i.nHoldout) < MIN_GROUP_SIZE
    ? "insufficient_sample" : ciLow > 0 || ciHigh < 0 ? "significant" : "not_significant";
  return { rateTreatment: rT, rateHoldout: rH, lift, ciLow, ciHigh, incrementalConversions: lift * i.nTreatment, reliability };
}

export const RELIABILITY_NOTE: Record<Reliability, string> = {
  no_holdout: "No randomised holdout group: results are observational and must not be read as incremental impact.",
  insufficient_sample: "Groups are too small for a reliable estimate. Treat the lift as indicative only.",
  not_significant: "The observed difference is within normal variation: no confirmed effect.",
  significant: "Treated members converted at a statistically distinguishable rate from the randomised holdout.",
};

/** Mean per-member value difference, scaled to treated members, with a z-based interval. */
export function meanLift(
  treatment: { n: number; mean: number; variance: number },
  holdout: { n: number; mean: number; variance: number },
): { perMember: number; total: number; ciLow: number; ciHigh: number } {
  const diff = treatment.mean - holdout.mean;
  const se = Math.sqrt(treatment.variance / Math.max(1, treatment.n) + holdout.variance / Math.max(1, holdout.n));
  return { perMember: diff, total: diff * treatment.n, ciLow: (diff - Z95 * se) * treatment.n, ciHigh: (diff + Z95 * se) * treatment.n };
}
