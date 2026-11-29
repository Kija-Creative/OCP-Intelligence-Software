import { describe, expect, it } from "vitest";
import { assessRisk, computeMetrics, type ActivityInput } from "@/modules/retention/scoring";
import { DEFAULT_RETENTION_CONFIG, mergeConfig } from "@/config/defaults";

const NOW = new Date("2026-03-11T16:00:00Z");
const DAY = 86_400_000;
const daysAgo = (...ds: number[]) => ds.map((d) => new Date(NOW.getTime() - d * DAY));
const cfg = DEFAULT_RETENTION_CONFIG;

/** `perWeek` classes/week evenly spread from `fromDay` to `toDay` days ago. */
function steady(perWeek: number, fromDay: number, toDay: number): number[] {
  const out: number[] = [];
  const step = 7 / perWeek;
  for (let d = fromDay; d >= toDay; d -= step) out.push(d);
  return out;
}
const activity = (days: number[], over: Partial<ActivityInput> = {}): ActivityInput => ({
  now: NOW, joinedAt: new Date(NOW.getTime() - 400 * DAY), attendedAt: daysAgo(...days), totalAttended: days.length + 40,
  cancellations28d: 0, upcomingBookings: 0, ...over,
});

describe("risk scoring: synthetic validation cases", () => {
  it("steady 3x/week attender who came yesterday is healthy", () => {
    const r = assessRisk(activity([...steady(3, 55, 1)]), cfg);
    expect(r.classification).toBe("healthy");
    expect(r.score).toBeLessThan(cfg.thresholds.declining);
  });

  it("the same 10-day absence is far riskier for a 3x/week member than a 1x/week member", () => {
    const heavy = assessRisk(activity(steady(3, 66, 10)), cfg);
    const light = assessRisk(activity(steady(1, 66, 10)), cfg);
    expect(heavy.classification).toBe("at_risk");
    expect(light.classification).toBe("healthy");
    expect(heavy.score - light.score).toBeGreaterThan(30);
  });

  it("a halved cadence with recent attendance is flagged as declining, not at risk", () => {
    const r = assessRisk(activity([...steady(4, 55, 29), ...steady(2, 27, 2)]), cfg);
    expect(r.classification).toBe("declining");
    expect(r.factors.find((f) => f.key === "cadence_decline")!.points).toBeGreaterThan(20);
  });

  it("ordinary week-to-week variation (30% dip) is not flagged", () => {
    const r = assessRisk(activity([...steady(3, 55, 29), ...steady(2.1, 27, 2)]), cfg);
    expect(r.classification).toBe("healthy");
  });

  it("no class for 30+ days is inactive regardless of score", () => {
    const r = assessRisk(activity(steady(2, 120, 45)), cfg);
    expect(r.classification).toBe("inactive");
    expect(r.daysSinceLast).toBeGreaterThanOrEqual(45); // steady() steps by 3.5 days, so the last event lands slightly earlier
  });

  it("too few recent classes is insufficient history rather than a guess", () => {
    const r = assessRisk(activity([20, 12]), cfg);
    expect(r.classification).toBe("insufficient_history");
  });

  it("newly enrolled members are evaluated separately", () => {
    const r = assessRisk(activity([8, 5, 2], { joinedAt: new Date(NOW.getTime() - 10 * DAY), totalAttended: 3 }), cfg);
    expect(r.classification).toBe("insufficient_history");
    expect(r.summary).toMatch(/Newly enrolled/);
  });

  it("members who never attended have insufficient history", () => {
    expect(assessRisk(activity([], { totalAttended: 0 }), cfg).classification).toBe("insufficient_history");
  });

  it("an upcoming booking reduces the score by the configured credit", () => {
    const days = steady(3, 66, 10);
    const without = assessRisk(activity(days), cfg);
    const withBooking = assessRisk(activity(days, { upcomingBookings: 1 }), cfg);
    expect(without.score - withBooking.score).toBe(cfg.upcomingBookingCredit);
    expect(withBooking.factors.some((f) => f.key === "upcoming_booking")).toBe(true);
  });

  it("recent cancellations add risk", () => {
    const days = steady(2, 55, 5);
    const a = assessRisk(activity(days), cfg);
    const b = assessRisk(activity(days, { cancellations28d: 4 }), cfg);
    expect(b.score).toBeGreaterThan(a.score);
  });

  it("every factor is explainable: points sum to the score (before clamping/credit rounding)", () => {
    const r = assessRisk(activity(steady(3, 66, 10)), cfg);
    const sum = r.factors.reduce((s, f) => s + f.points, 0);
    expect(Math.abs(Math.round(sum) - r.score)).toBeLessThanOrEqual(1);
    for (const f of r.factors) expect(f.detail.length).toBeGreaterThan(10);
  });

  it("is administrator-configurable: lowering the at-risk threshold reclassifies", () => {
    const days = [...steady(4, 55, 29), ...steady(2, 27, 2)];
    expect(assessRisk(activity(days), cfg).classification).toBe("declining");
    const strict = mergeConfig(cfg, { thresholds: { atRisk: 25 } });
    expect(assessRisk(activity(days), strict).classification).toBe("at_risk");
  });

  it("is deterministic", () => {
    const a = assessRisk(activity(steady(3, 60, 8)), cfg);
    const b = assessRisk(activity(steady(3, 60, 8)), cfg);
    expect(a).toEqual(b);
  });
});

describe("attendance metrics", () => {
  it("computes 28 and 56 day windows and cadence", () => {
    const m = computeMetrics(activity([...steady(2, 55, 29), ...steady(3, 27, 1)]), cfg);
    expect(m.attended28d).toBeGreaterThan(m.attended56d - m.attended28d - 1);
    expect(m.attended56d).toBe(m.attended28d + Math.round(m.baselineRate * 4));
    expect(m.daysSinceLast).toBe(1);
  });
  it("ignores attendance in the future", () => {
    const m = computeMetrics(activity([-3, 2]), cfg);
    expect(m.daysSinceLast).toBe(2);
  });
});
