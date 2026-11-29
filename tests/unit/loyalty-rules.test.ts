import { describe, expect, it } from "vitest";
import {
  crossedMilestones, cycleState, evaluateEligibility, nextMilestone, normalizeRedemptionCode, resolveBonus,
  type AttendanceFacts, type ProgramConfig,
} from "@/modules/loyalty/rules";

const program: ProgramConfig = {
  id: "p", cycleLength: 10, stampsPerClass: 1, historicalCreditEnabled: false, historicalCreditCutoff: null,
  maxStampMultiplier: 2, eligibility: {},
};
const account = { enrolledAt: new Date("2026-01-01T00:00:00Z"), status: "active" as const };
const facts = (over: Partial<AttendanceFacts> = {}): AttendanceFacts => ({
  attendanceStatus: "checked_in", verified: true, occurredAt: new Date("2026-02-01T12:00:00Z"), classStatus: "completed",
  classTypeId: "t1", locationId: "l1", reservationStatus: "confirmed", bookingChannel: "app", membershipType: "unlimited", ...over,
});
const rules = [
  { id: "socks", milestoneStamps: 5, repeatEachCycle: true },
  { id: "guest", milestoneStamps: 10, repeatEachCycle: true },
];

describe("eligibility", () => {
  it("a verified check-in at a completed class from a confirmed reservation is eligible", () => {
    expect(evaluateEligibility(program, account, facts())).toEqual({ eligible: true, reasons: [] });
  });
  it.each([
    ["no-show", { attendanceStatus: "no_show" as const }, "not_checked_in"],
    ["unverified", { verified: false }, "not_verified"],
    ["canceled class", { classStatus: "canceled" as const }, "class_canceled"],
    ["canceled reservation", { reservationStatus: "canceled" as const }, "reservation_not_confirmed"],
    ["late-canceled reservation", { reservationStatus: "late_canceled" as const }, "reservation_not_confirmed"],
    ["waitlist entry", { reservationStatus: "waitlisted" as const }, "reservation_not_confirmed"],
    ["before enrollment", { occurredAt: new Date("2025-12-31T00:00:00Z") }, "before_enrollment"],
  ])("rejects %s", (_n, over, reason) => {
    const r = evaluateEligibility(program, account, facts(over));
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain(reason);
  });
  it("suspended accounts earn nothing", () => {
    expect(evaluateEligibility(program, { ...account, status: "suspended" }, facts()).reasons).toContain("account_not_active");
  });
  it("applies membership, class type, studio and channel restrictions", () => {
    const p = { ...program, eligibility: { membership_types: ["unlimited"], class_type_ids: ["t1"], location_ids: ["l1"], booking_channels: ["app", "web"] } };
    expect(evaluateEligibility(p, account, facts()).eligible).toBe(true);
    expect(evaluateEligibility(p, account, facts({ membershipType: "drop_in" })).reasons).toContain("membership_type_excluded");
    expect(evaluateEligibility(p, account, facts({ classTypeId: "t9" })).reasons).toContain("class_type_excluded");
    expect(evaluateEligibility(p, account, facts({ locationId: "l9" })).reasons).toContain("location_excluded");
    expect(evaluateEligibility(p, account, facts({ bookingChannel: "classpass" })).reasons).toContain("channel_excluded");
  });
  it("historical credit applies only when enabled, back to the fixed cutoff", () => {
    const old = facts({ occurredAt: new Date("2025-12-15T00:00:00Z") });
    expect(evaluateEligibility(program, account, old).eligible).toBe(false);
    const hist = { ...program, historicalCreditEnabled: true, historicalCreditCutoff: "2025-12-01" };
    expect(evaluateEligibility(hist, account, old).eligible).toBe(true);
    expect(evaluateEligibility(hist, account, facts({ occurredAt: new Date("2025-11-30T00:00:00Z") })).eligible).toBe(false);
  });
});

describe("cycles and milestones", () => {
  it("starts the next card automatically when the current one is full", () => {
    expect(cycleState(9, 10)).toEqual({ completedCycles: 0, currentCycle: 1, currentCycleStamps: 9 });
    expect(cycleState(10, 10)).toEqual({ completedCycles: 1, currentCycle: 2, currentCycleStamps: 0 });
    expect(cycleState(11, 10)).toEqual({ completedCycles: 1, currentCycle: 2, currentCycleStamps: 1 });
  });
  it("five stamps unlock socks; ten unlock the guest pass", () => {
    expect(crossedMilestones(4, 5, 10, rules)).toEqual([{ ruleId: "socks", cycleNumber: 1, threshold: 5 }]);
    expect(crossedMilestones(9, 10, 10, rules)).toEqual([{ ruleId: "guest", cycleNumber: 1, threshold: 10 }]);
  });
  it("repeats each cycle", () => {
    expect(crossedMilestones(14, 15, 10, rules)).toEqual([{ ruleId: "socks", cycleNumber: 2, threshold: 15 }]);
    expect(crossedMilestones(19, 20, 10, rules)).toEqual([{ ruleId: "guest", cycleNumber: 2, threshold: 20 }]);
  });
  it("a double-stamp jump can cross several milestones exactly once each", () => {
    const r = crossedMilestones(4, 11, 10, rules);
    expect(r.map((x) => `${x.ruleId}:${x.cycleNumber}`)).toEqual(["socks:1", "guest:1"]);
    expect(crossedMilestones(8, 16, 10, rules).map((x) => `${x.ruleId}:${x.cycleNumber}`)).toEqual(["guest:1", "socks:2"]);
  });
  it("returns nothing when the total does not increase and never double counts", () => {
    expect(crossedMilestones(5, 5, 10, rules)).toEqual([]);
    expect(crossedMilestones(6, 5, 10, rules)).toEqual([]);
    expect(crossedMilestones(5, 6, 10, rules)).toEqual([]);
  });
  it("one-off rewards do not repeat", () => {
    const once = [{ id: "welcome", milestoneStamps: 3, repeatEachCycle: false }];
    expect(crossedMilestones(12, 13, 10, once)).toEqual([]);
    expect(crossedMilestones(2, 3, 10, once)).toHaveLength(1);
  });
  it("finds the next milestone", () => {
    expect(nextMilestone(3, 10, rules)).toMatchObject({ ruleId: "socks", stampsAway: 2 });
    expect(nextMilestone(5, 10, rules)).toMatchObject({ ruleId: "guest", stampsAway: 5 });
    expect(nextMilestone(10, 10, rules)).toMatchObject({ ruleId: "socks", stampsAway: 5, cycleNumber: 2 });
  });
});

describe("bonus promotions", () => {
  const promo = (id: string, multiplier: number, over: Partial<Parameters<typeof resolveBonus>[1][number]> = {}) => ({
    promotionId: id, multiplier, remainingForMember: null, remainingTotal: null, startsAt: new Date("2026-03-01T00:00:00Z"), ...over,
  });
  it("double stamps give exactly one bonus stamp for one base stamp", () => {
    expect(resolveBonus(1, [promo("a", 2)], 2)).toMatchObject({ promotionId: "a", bonusStamps: 1, effectiveMultiplier: 2 });
  });
  it("overlapping promotions never stack", () => {
    const r = resolveBonus(1, [promo("a", 2), promo("b", 2)], 2);
    expect(r.bonusStamps).toBe(1);
    expect(r.notes.join()).toMatch(/do not stack/);
  });
  it("clamps to the program multiplier ceiling", () => {
    expect(resolveBonus(1, [promo("a", 5)], 2).bonusStamps).toBe(1);
    expect(resolveBonus(1, [promo("a", 3)], 3).bonusStamps).toBe(2);
  });
  it("honours per-member and total bonus caps and never exceeds them", () => {
    expect(resolveBonus(1, [promo("a", 2, { remainingForMember: 0 })], 2).bonusStamps).toBe(0);
    expect(resolveBonus(2, [promo("a", 3, { remainingForMember: 1 })], 3).bonusStamps).toBe(1);
    expect(resolveBonus(1, [promo("a", 2, { remainingTotal: 0 })], 2).bonusStamps).toBe(0);
  });
  it("no promotion means no bonus", () => {
    expect(resolveBonus(1, [], 2)).toMatchObject({ promotionId: null, bonusStamps: 0 });
  });
});

it("normalizes hand-typed redemption codes", () => {
  expect(normalizeRedemptionCode(" k7m-2xq9 ")).toBe("K7M2XQ9");
});
