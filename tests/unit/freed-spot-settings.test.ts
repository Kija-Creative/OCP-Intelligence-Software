import { describe, expect, it } from "vitest";
import { DEFAULT_OCCUPANCY_CONFIG, mergeConfig, type OccupancyConfig } from "@/config/defaults";
import { occupancySchema } from "@/modules/settings/schemas";

const base = { lowOccupancyThreshold: 0.6, targetOccupancy: 0.8, evaluateHoursBefore: [24, 6], minNoticeHours: 3, minOpenSpots: 2, maxRecipientsPerClass: 25, bonusMultiplier: 2 };
const freed = { enabled: true, maxHoursBeforeStart: 24, minNoticeHours: 2, bonusMultiplier: 2, autoSend: false, waveSize: 3, waveMinutes: 20 };

describe("freed-spot settings", () => {
  it("defaults are on, 24 h short-notice window, 2 h minimum notice, double stamps, groups of 3 every 20 minutes, and NOT automatic", () => {
    expect(DEFAULT_OCCUPANCY_CONFIG.freedSpot).toEqual(freed);
  });

  it("accepts a full block and an omitted block (omitted = keep what is stored)", () => {
    expect(occupancySchema.safeParse({ ...base, freedSpot: freed }).success).toBe(true);
    expect(occupancySchema.safeParse(base).success).toBe(true);
  });

  it.each([
    ["short-notice window below 1 hour", { maxHoursBeforeStart: 0 }],
    ["short-notice window above 72 hours", { maxHoursBeforeStart: 100 }],
    ["minimum notice not shorter than the window", { minNoticeHours: 24 }],
    ["negative minimum notice", { minNoticeHours: -1 }],
    ["multiplier of 1 (not a bonus)", { bonusMultiplier: 1 }],
    ["automatic sending that is not a boolean", { autoSend: "yes" }],
    ["a group size of 0", { waveSize: 0 }],
    ["a group size above 10", { waveSize: 11 }],
    ["waiting less than 5 minutes between groups", { waveMinutes: 2 }],
    ["waiting more than 2 hours between groups", { waveMinutes: 200 }],
  ])("rejects %s", (_what, patch) => {
    expect(occupancySchema.safeParse({ ...base, freedSpot: { ...freed, ...patch } }).success).toBe(false);
  });

  it("an organization saved before this feature existed gets the defaults", () => {
    const stored = { lowOccupancyThreshold: 0.5 }; // no freedSpot key at all
    const cfg = mergeConfig(DEFAULT_OCCUPANCY_CONFIG, stored) as OccupancyConfig;
    expect(cfg.freedSpot).toEqual(freed);
    expect(cfg.lowOccupancyThreshold).toBe(0.5);
  });

  it("a partially stored block is completed from the defaults", () => {
    const cfg = mergeConfig(DEFAULT_OCCUPANCY_CONFIG, { freedSpot: { autoSend: true } }) as OccupancyConfig;
    expect(cfg.freedSpot).toEqual({ ...freed, autoSend: true });
  });
});
