import { describe, expect, it } from "vitest";
import { freedSpotFit, type MemberContext } from "@/modules/campaigns/eligibility";

const TZ = "America/Chicago";
// Wed 2026-03-11 17:00 in Dallas (CDT)
const STARTS = new Date("2026-03-11T22:00:00Z");
const target = { startsAt: STARTS, locationId: "L1", instructorId: "T1" };

function ctx(profile: Partial<NonNullable<MemberContext["profile"]>> | null, over: Partial<MemberContext> = {}): MemberContext {
  return {
    memberId: "m", firstName: "A", email: "a@example.test", phone: null, excluded: false, preferredLocationId: "L1", membership: { type: "unlimited", status: "active", creditsRemaining: null },
    profile: profile && { lastAttendedAt: null, preferredHours: [], preferredWeekdays: [], preferredInstructorIds: [], preferredLocationId: "L1", upcomingBookings: 0, attended28d: 4, ...profile },
    riskClass: null, daysSinceLast: 3, consent: {}, suppressed: {}, recentPromotional: [], claimedByOtherCampaign: false, ...over,
  };
}
const HOUR = 17, DAY = 3; // Wednesday = 3

describe("freedSpotFit: who would plausibly take THIS spot", () => {
  it("qualifies on their own slot (usual hour AND weekday)", () => {
    const f = freedSpotFit(ctx({ preferredHours: [HOUR], preferredWeekdays: [DAY] }), target, TZ);
    expect(f.qualifies).toBe(true);
    expect(f.signals).toContain("usually attends this day and hour");
  });

  it("qualifies on a favorite instructor, even at another time and another studio", () => {
    const f = freedSpotFit(ctx({ preferredInstructorIds: ["T1"], preferredHours: [7], preferredWeekdays: [1], preferredLocationId: "L2" }, { preferredLocationId: "L2" }), target, TZ);
    expect(f.qualifies).toBe(true);
    expect(f.signals).toContain("favorite instructor is teaching");
  });

  it("qualifies on usual hour at their usual studio (a different weekday)", () => {
    expect(freedSpotFit(ctx({ preferredHours: [HOUR], preferredWeekdays: [1] }), target, TZ).qualifies).toBe(true);
  });

  it.each([
    ["only lives near the studio (usual studio, nothing else)", { preferredHours: [7], preferredWeekdays: [1] }],
    ["usual hour but at a different studio and another day", { preferredHours: [HOUR], preferredWeekdays: [1], preferredLocationId: "L2" }],
    ["usual weekday only", { preferredHours: [7], preferredWeekdays: [DAY] }],
    ["nothing in common", { preferredHours: [6], preferredWeekdays: [0] }],
  ])("does not qualify: %s", (_what, p) => {
    const other = (p as { preferredLocationId?: string }).preferredLocationId;
    expect(freedSpotFit(ctx(p, other ? { preferredLocationId: other } : {}), target, TZ).qualifies).toBe(false);
  });

  it("never qualifies someone who has not attended in the last 28 days, or has no history at all", () => {
    expect(freedSpotFit(ctx({ preferredHours: [HOUR], preferredWeekdays: [DAY], attended28d: 0 }), target, TZ).qualifies).toBe(false);
    expect(freedSpotFit(ctx(null), target, TZ).qualifies).toBe(false);
  });

  it("scores their own slot above a teacher's fan above hour-and-studio, for ranking", () => {
    const slot = freedSpotFit(ctx({ preferredHours: [HOUR], preferredWeekdays: [DAY] }), target, TZ).score; // 4+2+2+1
    const fan = freedSpotFit(ctx({ preferredInstructorIds: ["T1"] }, { preferredLocationId: "L2" }), target, TZ).score; // 4+1
    const hourStudio = freedSpotFit(ctx({ preferredHours: [HOUR], preferredWeekdays: [1] }), target, TZ).score; // 4+2+1
    expect(slot).toBeGreaterThan(hourStudio);
    expect(hourStudio).toBeGreaterThan(fan);
  });

  it("uses the studio's local clock, not UTC", () => {
    // 22:00 UTC is hour 17 in Dallas but hour 22 in UTC: an attender whose usual hour is 22 is NOT a match
    expect(freedSpotFit(ctx({ preferredHours: [22], preferredWeekdays: [DAY] }), target, TZ).qualifies).toBe(false);
  });
});
