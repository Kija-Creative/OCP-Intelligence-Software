import { describe, expect, it } from "vitest";
import {
  CONSENT_TEXT_VERSION, buildStampCard, consentCopy, describeEligibility, enrollInputSchema, formatRedemptionCode, lowerFirst, matchesPreferredHour,
  maskEmail, maskPhone, parsePage, phoneLast4, pickDemoSpread, safeHttpsUrl, stampsAwayCopy, verifiedBookingLink, type CardRule,
} from "@/modules/loyalty/portal";
import { brandVars, contrastRatio, safeColor } from "@/components/member/branding";

const RULES: CardRule[] = [
  { id: "socks", name: "Complimentary grip socks", rewardType: "grip_socks", milestoneStamps: 5, repeatEachCycle: true },
  { id: "pass", name: "Guest pass", rewardType: "guest_pass", milestoneStamps: 10, repeatEachCycle: true },
];
const card = (lifetimeStamps: number, issued: Parameters<typeof buildStampCard>[0]["issued"] = [], rules = RULES, cycleLength = 10) =>
  buildStampCard({ cycleLength, lifetimeStamps, rules, issued });
const states = (c: ReturnType<typeof card>) => c.slots.map((s) => s.state);

describe("stamp card view model", () => {
  it("a new member: every plain stamp is 'ahead' and both rewards are future milestones", () => {
    const c = card(0);
    expect(c.currentCycle).toBe(1);
    expect(c.currentCycleStamps).toBe(0);
    expect(states(c)).toEqual(["ahead", "ahead", "ahead", "ahead", "milestone_ahead", "ahead", "ahead", "ahead", "ahead", "milestone_ahead"]);
    expect(c.next).toMatchObject({ name: "Complimentary grip socks", stampsAway: 5, fraction: 0 });
    expect(c.next?.text).toBe("5 more stamps to complimentary grip socks");
  });

  it("distinguishes earned, available-reward and future-milestone slots (and labels each in words)", () => {
    const c = card(6, [{ ruleId: "socks", cycleNumber: 1, status: "available" }]);
    expect(states(c)).toEqual(["earned", "earned", "earned", "earned", "reward_ready", "earned", "ahead", "ahead", "ahead", "milestone_ahead"]);
    expect(new Set(states(c))).toEqual(new Set(["earned", "reward_ready", "ahead", "milestone_ahead"]));
    // text, not colour alone: every state has its own distinguishing wording
    expect(c.slots[0].label).toBe("Stamp 1 of 10: earned");
    expect(c.slots[4].label).toContain("reward ready");
    expect(c.slots[9].label).toContain("reward ahead");
    expect(c.slots[6].label).toContain("still to earn");
    expect(c.milestones.map((m) => [m.name, m.state])).toEqual([["Complimentary grip socks", "ready"], ["Guest pass", "ahead"]]);
    expect(c.milestones[0].text).toContain("show it at the desk");
    expect(c.milestones[1].text).toBe("4 more stamps to go");
    expect(c.next).toMatchObject({ name: "Guest pass", stampsAway: 4 });
    expect(c.next?.fraction).toBeCloseTo(0.2, 5); // 1 of the 5 stamps between the two rewards
  });

  it("shows used, expired and withdrawn rewards differently from a ready one", () => {
    expect(states(card(5, [{ ruleId: "socks", cycleNumber: 1, status: "redeemed" }]))[4]).toBe("reward_used");
    expect(states(card(5, [{ ruleId: "socks", cycleNumber: 1, status: "expired" }]))[4]).toBe("reward_closed");
    expect(states(card(5, [{ ruleId: "socks", cycleNumber: 1, status: "voided" }]))[4]).toBe("reward_closed");
    // reached but no reward issued (e.g. out of stock): honest, not "ready"
    const pending = card(5);
    expect(pending.slots[4].state).toBe("earned");
    expect(pending.milestones[0]).toMatchObject({ state: "pending" });
    expect(pending.milestones[0].text).toContain("studio will confirm");
  });

  it("completing a card starts a fresh one; earlier cards' rewards are not drawn on the new card", () => {
    const c = card(10, [{ ruleId: "socks", cycleNumber: 1, status: "available" }, { ruleId: "pass", cycleNumber: 1, status: "available" }]);
    expect(c).toMatchObject({ currentCycle: 2, currentCycleStamps: 0, completedCycles: 1, justCompleted: true });
    expect(states(c).every((s) => s === "ahead" || s === "milestone_ahead")).toBe(true);
    const c2 = card(17, [{ ruleId: "socks", cycleNumber: 2, status: "available" }]);
    expect(c2).toMatchObject({ currentCycle: 2, currentCycleStamps: 7, completedCycles: 1, justCompleted: false });
    expect(c2.slots[4].state).toBe("reward_ready");
    expect(c2.next).toMatchObject({ name: "Guest pass", stampsAway: 3 });
  });

  it("a one-off reward only appears on the first card; unreachable milestones are ignored", () => {
    const rules: CardRule[] = [...RULES, { id: "welcome", name: "Welcome gift", rewardType: "custom", milestoneStamps: 2, repeatEachCycle: false }, { id: "bad", name: "Impossible", rewardType: "custom", milestoneStamps: 99, repeatEachCycle: true }];
    expect(card(0, [], rules).milestones.map((m) => m.ruleId)).toEqual(["welcome", "socks", "pass"]);
    expect(card(12, [], rules).milestones.map((m) => m.ruleId)).toEqual(["socks", "pass"]);
  });

  it("with no reward rules there is no 'next reward'", () => {
    expect(card(3, [], []).next).toBeNull();
    expect(states(card(3, [], [])).filter((s) => s === "earned")).toHaveLength(3);
  });

  it("a double-stamp jump over a milestone is handled (lifetime comes from the ledger total)", () => {
    const c = card(9, [{ ruleId: "socks", cycleNumber: 1, status: "available" }]);
    expect(c.currentCycleStamps).toBe(9);
    expect(c.next).toMatchObject({ name: "Guest pass", stampsAway: 1 });
    expect(c.next?.fraction).toBeCloseTo(0.8, 5);
  });
});

describe("copy and formatting helpers", () => {
  it("writes the 'stamps to go' copy with correct plurals", () => {
    expect(stampsAwayCopy(2, "Grip socks")).toBe("2 more stamps to grip socks");
    expect(stampsAwayCopy(1, "Guest pass")).toBe("1 more stamp to guest pass");
  });
  it("lowercases the first letter only when it is a normal capital, never an acronym", () => {
    expect(lowerFirst("Complimentary class")).toBe("complimentary class");
    expect(lowerFirst("VIP pass")).toBe("VIP pass");
    expect(lowerFirst("")).toBe("");
  });
  it("formats redemption codes in groups for reading aloud", () => {
    expect(formatRedemptionCode("K7M2XQ9P")).toBe("K7M2-XQ9P");
    expect(formatRedemptionCode("k7m 2-xq9p")).toBe("K7M2-XQ9P");
  });
  it("masks contact details", () => {
    expect(maskEmail("jane.doe@example.test")).toMatch(/^j•+@example\.test$/);
    expect(maskEmail("jane.doe@example.test")).not.toContain("jane.doe");
    expect(maskEmail(null)).toBeNull();
    expect(maskPhone("+12145551234")).toBe("•••• 1234");
    expect(maskPhone("12")).toBeNull();
  });
  it("extracts the last four phone digits", () => {
    expect(phoneLast4("+1 (214) 555-1234")).toBe("1234");
    expect(phoneLast4("123")).toBeNull();
    expect(phoneLast4(null)).toBeNull();
  });
  it("only allows plain https URLs as external links", () => {
    expect(safeHttpsUrl("https://example.test/terms")).toBe("https://example.test/terms");
    for (const bad of ["http://example.test", "javascript:alert(1)", "//example.test", "https://user:pw@example.test", "not a url", "", null, undefined])
      expect(safeHttpsUrl(bad as string | null | undefined)).toBeNull();
  });
  it("parses the page query defensively", () => {
    expect(parsePage("3")).toBe(3);
    expect(parsePage(["2", "9"])).toBe(2);
    for (const bad of ["0", "-1", "1.5", "abc", "999999", undefined]) expect(parsePage(bad)).toBe(1);
  });
  it("describes program eligibility rules in words", () => {
    const studios = new Map([["l1", "Bishop Arts"]]);
    expect(describeEligibility({}, studios)).toEqual([]);
    expect(describeEligibility({ membership_types: ["class_pack", "unlimited"], location_ids: ["l1"] }, studios)).toEqual(["Membership types: class pack, unlimited", "Studios: Bishop Arts"]);
  });
});

describe("verified booking links", () => {
  const allowedHosts = ["oakcliffpilates.com", "arketa.com"];
  it("prefers the class URL, then the studio schedule, then the organization schedule", () => {
    const all = { classBookingUrl: "https://www.arketa.com/c/1", locationScheduleUrl: "https://oakcliffpilates.com/bishop", brandingScheduleUrl: "https://oakcliffpilates.com/", allowedHosts };
    expect(verifiedBookingLink(all)).toEqual({ url: "https://www.arketa.com/c/1", source: "class" });
    expect(verifiedBookingLink({ ...all, classBookingUrl: null })).toEqual({ url: "https://oakcliffpilates.com/bishop", source: "studio" });
    expect(verifiedBookingLink({ ...all, classBookingUrl: null, locationScheduleUrl: undefined })).toEqual({ url: "https://oakcliffpilates.com/", source: "organization" });
  });
  it("skips an unverified candidate and falls through to the next verified one", () => {
    expect(verifiedBookingLink({ classBookingUrl: "https://evil.example/book", locationScheduleUrl: "https://oakcliffpilates.com/s", allowedHosts })?.source).toBe("studio");
  });
  it("never returns an unverified link: wrong host, http, look-alike host, user-info, junk, empty", () => {
    for (const url of ["https://evil.example/x", "http://oakcliffpilates.com/x", "https://oakcliffpilates.com.evil.example/x", "https://notoakcliffpilates.com/x",
      "https://user:pw@oakcliffpilates.com/x", "javascript:alert(1)", "not a url", ""])
      expect(verifiedBookingLink({ classBookingUrl: url, locationScheduleUrl: url, brandingScheduleUrl: url, allowedHosts })).toBeNull();
    expect(verifiedBookingLink({ allowedHosts })).toBeNull();
    expect(verifiedBookingLink({ classBookingUrl: "https://oakcliffpilates.com/x", allowedHosts: [] })).toBeNull();
  });
  it("accepts a subdomain of an allowed host", () => {
    expect(verifiedBookingLink({ classBookingUrl: "https://book.arketa.com/x", allowedHosts })?.url).toBe("https://book.arketa.com/x");
  });
});

describe("preferred-hour matching", () => {
  const tz = "America/Chicago";
  const tenAm = new Date("2026-03-12T15:00:00Z"); // 10:00 CDT
  it("matches the class hour, and the hour a check-in a few minutes early would fall in", () => {
    expect(matchesPreferredHour(tenAm, tz, [10])).toBe(true);
    expect(matchesPreferredHour(tenAm, tz, [9])).toBe(true); // 9:45 check-in
    expect(matchesPreferredHour(tenAm, tz, [11, 18])).toBe(false);
    expect(matchesPreferredHour(tenAm, tz, [])).toBe(false);
  });
  it("uses the organization's zone, not UTC", () => {
    expect(matchesPreferredHour(tenAm, tz, [15])).toBe(false);
  });
});

describe("enrolment input", () => {
  const good = { slug: "oak-cliff-pilates", email: "  Jane.Doe@Example.TEST ", phoneLast4: "1234", acceptedTerms: true };
  it("normalises the email and accepts a valid request", () => {
    const r = enrollInputSchema.safeParse(good);
    expect(r.success && r.data.email).toBe("jane.doe@example.test");
  });
  it.each([
    [{ email: "nope" }, "email"], [{ phoneLast4: "12" }, "phoneLast4"], [{ phoneLast4: "12a4" }, "phoneLast4"], [{ phoneLast4: "12345" }, "phoneLast4"],
    [{ acceptedTerms: false }, "acceptedTerms"], [{ slug: "Bad Slug!" }, "slug"], [{ slug: "../etc" }, "slug"],
  ])("rejects %j", (over, field) => {
    const r = enrollInputSchema.safeParse({ ...good, ...over });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.path[0])).toContain(field);
  });
});

describe("consent wording", () => {
  it("names the business, versions the text, and carries the SMS disclosures", () => {
    const c = consentCopy("Oak Cliff Pilates");
    expect(CONSENT_TEXT_VERSION).toMatch(/\S/);
    expect(c.email.wording).toContain("Oak Cliff Pilates");
    expect(c.sms.wording).toMatch(/Reply STOP/);
    expect(c.sms.wording).toMatch(/not a condition of any purchase/);
    expect(c.transactional).toMatch(/always on/);
  });
});

describe("demonstration member spread", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, lifetimeStamps: 40 - i, rewardsReady: i === 20 ? 1 : 0 }));
  it("picks members across the whole progress range, highest first, including one with a reward ready", () => {
    const picks = pickDemoSpread(rows, 6);
    expect(picks).toHaveLength(6);
    expect(picks[0].lifetimeStamps).toBe(40);
    expect(picks.at(-1)?.lifetimeStamps).toBe(1);
    expect(picks.some((p) => p.rewardsReady > 0)).toBe(true);
    expect(picks.map((p) => p.lifetimeStamps)).toEqual([...picks.map((p) => p.lifetimeStamps)].sort((a, b) => b - a));
  });
  it("returns everyone when there are fewer than requested", () => {
    expect(pickDemoSpread(rows.slice(0, 3), 6)).toHaveLength(3);
  });
});

describe("organization branding", () => {
  it("rejects anything that is not a strict #rrggbb colour (no CSS injection through tenant settings)", () => {
    expect(safeColor("#1B3A2F", "#000000")).toBe("#1b3a2f");
    for (const bad of ["red", "#123", "#12345g", "red; background:url(//x)", "url(javascript:1)", "", null, undefined])
      expect(safeColor(bad as string | null | undefined, "#abcdef")).toBe("#abcdef");
  });
  it("darkens a light brand colour until white text on it is readable", () => {
    const v = brandVars({ primaryColor: "#f5e6a8", accentColor: "#e8b04a", inkColor: "#0f1713" });
    expect(contrastRatio(v["--brand"], "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(brandVars({ primaryColor: "#1b3a2f", accentColor: "#e8b04a", inkColor: "#0f1713" })["--brand"]).toBe("#1b3a2f");
  });
  it("picks a readable ink for the accent", () => {
    expect(brandVars({ primaryColor: "#1b3a2f", accentColor: "#ffe08a", inkColor: "#000000" })["--accent-ink"]).toBe("#0f1713");
    expect(brandVars({ primaryColor: "#1b3a2f", accentColor: "#5a2a82", inkColor: "#000000" })["--accent-ink"]).toBe("#ffffff");
  });
  it("falls back to the default identity for invalid colours", () => {
    expect(brandVars({ primaryColor: "javascript:1", accentColor: "x", inkColor: "y" })["--accent"]).toBe("#e8b04a");
  });
});
