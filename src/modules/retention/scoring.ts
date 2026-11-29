import type { RetentionConfig } from "@/config/defaults";

/**
 * Deterministic, explainable member risk score (0-100, higher = more attrition risk).
 *
 * IMPORTANT: this is a transparent heuristic, NOT a validated churn predictor. It has
 * been checked against hand-built synthetic cases (tests/unit/retention.test.ts) but
 * not against real outcomes. Do not describe it as predictive until it has been
 * back-tested on actual retention data (see BUSINESS_RULES.md, "Validation").
 *
 * Formula (weights configurable in organization_settings.retention_config):
 *   score = 100 * Σ weight_i * subscore_i  -  upcomingBookingCredit (if booked ahead)
 *
 *   recency            gap ratio r = daysSinceLast / expectedGap
 *                      0 at r <= gapRatio.zeroAt, 1 at r >= gapRatio.fullAt, linear between
 *                      (expectedGap = member's own median interval, falling back to 7/weeklyRate)
 *   cadenceDecline     min(1, ((baselineRate - recentRate) / baselineRate) / declineFullAt)
 *   absoluteInactivity min(1, daysSinceLast / thresholds.inactiveDays)
 *   cancellations      cancellations28d / (cancellations28d + attended28d)
 *
 * Because recency is relative to the member's own rhythm, a 3x/week member is flagged
 * after a much shorter absence than a 1x/week member.
 */

export type RiskClass = "healthy" | "declining" | "at_risk" | "inactive" | "insufficient_history";

export interface ActivityInput {
  now: Date;
  joinedAt: Date | null;
  /** Verified check-in timestamps (any order). */
  attendedAt: Date[];
  /** All-time verified check-ins (may exceed attendedAt.length which is windowed). */
  totalAttended: number;
  cancellations28d: number;
  upcomingBookings: number;
}

export interface RiskFactor {
  key: "recency" | "cadence_decline" | "absolute_inactivity" | "cancellations" | "upcoming_booking";
  label: string;
  /** 0-1 (credit factor: 0-1 share of the maximum credit applied). */
  subscore: number;
  weight: number;
  /** Points contributed to the 0-100 score (negative for credits). */
  points: number;
  detail: string;
}

export interface AttendanceMetrics {
  attended28d: number;
  attended56d: number;
  recentRate: number;
  baselineRate: number;
  weeklyCadence: number;
  medianIntervalDays: number | null;
  daysSinceLast: number | null;
  lastAttendedAt: Date | null;
}

export interface RiskAssessment extends AttendanceMetrics {
  score: number;
  classification: RiskClass;
  factors: RiskFactor[];
  summary: string;
}

const DAY = 86_400_000;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const round1 = (x: number) => Math.round(x * 10) / 10;

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function computeMetrics(a: ActivityInput, cfg: RetentionConfig): AttendanceMetrics {
  const t = a.now.getTime();
  const recentStart = t - cfg.recentWindowDays * DAY;
  const baselineStart = recentStart - cfg.baselineWindowDays * DAY;
  const times = a.attendedAt.map((d) => d.getTime()).filter((x) => x <= t).sort((x, y) => x - y);

  const recent = times.filter((x) => x > recentStart);
  const baseline = times.filter((x) => x > baselineStart && x <= recentStart);
  const recentRate = recent.length / (cfg.recentWindowDays / 7);
  const baselineRate = baseline.length / (cfg.baselineWindowDays / 7);

  const inWindow = times.filter((x) => x > baselineStart);
  const gaps: number[] = [];
  for (let i = 1; i < inWindow.length; i++) gaps.push((inWindow[i] - inWindow[i - 1]) / DAY);
  const last = times.length ? times[times.length - 1] : null;

  return {
    attended28d: recent.length,
    attended56d: recent.length + baseline.length,
    recentRate: round1(recentRate * 100) / 100,
    baselineRate: round1(baselineRate * 100) / 100,
    weeklyCadence: round1(((recent.length + baseline.length) / ((cfg.recentWindowDays + cfg.baselineWindowDays) / 7)) * 100) / 100,
    medianIntervalDays: gaps.length >= 2 ? round1((median(gaps) as number) * 10) / 10 : null,
    daysSinceLast: last === null ? null : Math.floor((t - last) / DAY),
    lastAttendedAt: last === null ? null : new Date(last),
  };
}

export function assessRisk(a: ActivityInput, cfg: RetentionConfig): RiskAssessment {
  const m = computeMetrics(a, cfg);
  const factors: RiskFactor[] = [];
  const D = m.daysSinceLast;

  const base = (cls: RiskClass, score: number, summary: string): RiskAssessment => ({ ...m, score, classification: cls, factors, summary });

  // Never attended: nothing to compare against. Newly enrolled members are judged separately.
  if (D === null || a.totalAttended === 0) {
    return base("insufficient_history", 0, "No verified attendance yet.");
  }
  const tenureDays = a.joinedAt ? (a.now.getTime() - a.joinedAt.getTime()) / DAY : Infinity;
  if (tenureDays < cfg.newMemberDays && D < cfg.thresholds.inactiveDays) {
    return base("insufficient_history", 0, `Newly enrolled (${Math.floor(tenureDays)} days): evaluated separately from established members.`);
  }

  // expected gap = member's own rhythm
  const rate = Math.max(m.baselineRate, m.recentRate);
  const expectedGap = m.medianIntervalDays ?? (rate > 0 ? 7 / rate : 14);
  const ratio = D / Math.max(1, expectedGap);
  const { zeroAt, fullAt } = cfg.gapRatio;
  const recency = clamp01((ratio - zeroAt) / (fullAt - zeroAt));
  const decline = m.baselineRate > 0 ? clamp01((m.baselineRate - m.recentRate) / m.baselineRate / cfg.declineFullAt) : 0;
  const inactivity = clamp01(D / cfg.thresholds.inactiveDays);
  const denom = a.cancellations28d + m.attended28d;
  const cancels = denom > 0 ? a.cancellations28d / denom : 0;

  const w = cfg.weights;
  const push = (key: RiskFactor["key"], label: string, sub: number, weight: number, detail: string) =>
    factors.push({ key, label, subscore: Math.round(sub * 100) / 100, weight, points: round1(sub * weight * 100), detail });
  push("recency", "Time since last class vs own rhythm", recency, w.recency,
    `${D} days since last class; usually every ${round1(expectedGap)} days (ratio ${round1(ratio)}).`);
  push("cadence_decline", "Drop from own recent baseline", decline, w.cadenceDecline,
    `${m.recentRate}/week now vs ${m.baselineRate}/week in the prior ${cfg.baselineWindowDays} days.`);
  push("absolute_inactivity", "Absolute time away", inactivity, w.absoluteInactivity,
    `${D} of ${cfg.thresholds.inactiveDays} days toward the inactivity threshold.`);
  push("cancellations", "Recent cancellations", cancels, w.cancellations,
    `${a.cancellations28d} cancellations vs ${m.attended28d} attended in the last ${cfg.recentWindowDays} days.`);

  let score = factors.reduce((s, f) => s + f.points, 0);
  if (a.upcomingBookings > 0) {
    factors.push({ key: "upcoming_booking", label: "Has an upcoming booking", subscore: 1, weight: 0, points: -cfg.upcomingBookingCredit,
      detail: `${a.upcomingBookings} upcoming booking(s) reduce risk by ${cfg.upcomingBookingCredit} points.` });
    score -= cfg.upcomingBookingCredit;
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  if (D >= cfg.thresholds.inactiveDays) return base("inactive", score, `No class for ${D} days (inactive threshold ${cfg.thresholds.inactiveDays}).`);
  if (m.attended56d < cfg.minHistoryClasses) return base("insufficient_history", score, `Only ${m.attended56d} classes in the last ${cfg.recentWindowDays + cfg.baselineWindowDays} days: not enough to judge a pattern.`);
  const cls: RiskClass = score >= cfg.thresholds.atRisk ? "at_risk" : score >= cfg.thresholds.declining ? "declining" : "healthy";
  const top = factors.filter((f) => f.points > 0).sort((x, y) => y.points - x.points)[0];
  return base(cls, score, top ? `Score ${score}. Largest factor: ${top.label} (${top.points} pts).` : `Score ${score}. Attendance in line with own pattern.`);
}
