import { describe, expect, it } from "vitest";
import { fmtDate, fmtDuration, fmtHours, fmtPct } from "@/components/reports/format";

describe("report formatting helpers", () => {
  it("formats durations in hours below two days and days above", () => {
    expect(fmtDuration(5)).toBe("5 h");
    expect(fmtDuration(47.96)).toBe("48 h");
    expect(fmtDuration(48)).toBe("2 days");
    expect(fmtDuration(60)).toBe("2.5 days");
    expect(fmtDuration(-5)).toBe("5 h");
  });

  it("describes a signed hour count relative to now", () => {
    expect(fmtHours(20)).toBe("in 20 h");
    expect(fmtHours(0)).toBe("in 0 h");
    expect(fmtHours(-3.5)).toBe("3.5 h ago");
    expect(fmtHours(-100)).toBe("4.2 days ago");
  });

  it("shows an en dash instead of NaN or a made-up zero when there is nothing to measure", () => {
    expect(fmtPct(null)).toBe("–");
    expect(fmtPct(undefined)).toBe("–");
    expect(fmtPct(0.456)).toBe("46%");
    expect(fmtPct(0.456, 1)).toBe("45.6%");
    expect(fmtPct(0)).toBe("0%");
  });

  it("formats dates in the organization's zone, not the server's", () => {
    const instant = new Date("2026-03-11T03:30:00Z"); // still March 10 in Dallas
    expect(fmtDate(instant, "America/Chicago")).toBe("Mar 10, 2026");
    expect(fmtDate(instant, "Pacific/Auckland")).toBe("Mar 11, 2026");
  });
});
