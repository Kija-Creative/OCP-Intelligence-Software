import { z } from "zod";

/**
 * Campaign-creation rules shared by the browser form and the server command. Pure: no I/O.
 * The engine (service.ts) decides WHO is messaged; this file only decides what a staff member may ask for.
 */

/** Win-back triggers. `rule` is exactly what campaigns/service.ts `triggerMet` evaluates. */
export const WIN_BACK_PRESETS = {
  days_7_14: { label: "7 to 14 days without attendance", short: "7-14 days", rule: { kind: "days_without_attendance", days: 7, maxDays: 14 } },
  days_14_30: { label: "14 to 30 days without attendance", short: "14-30 days", rule: { kind: "days_without_attendance", days: 14, maxDays: 30 } },
  days_30_plus: { label: "30 or more days without attendance", short: "30+ days", rule: { kind: "days_without_attendance", days: 30 } },
  below_baseline: { label: "Attending less than their own usual pattern", short: "Below personal baseline", rule: { kind: "below_personal_baseline" } },
  recently_canceled: { label: "Membership recently canceled", short: "Recently canceled", rule: { kind: "membership_recently_canceled" } },
} as const;
export type WinBackPreset = keyof typeof WIN_BACK_PRESETS;
export const WIN_BACK_PRESET_IDS = Object.keys(WIN_BACK_PRESETS) as [WinBackPreset, ...WinBackPreset[]];

export const OBJECTIVES: readonly { id: string; label: string; built: boolean; automatic?: boolean; note: string }[] = [
  { id: "quiet_class", label: "Fill a quiet class", built: true, note: "Invite members who are likely to attend a specific under-booked class, with a bonus-stamp incentive." },
  { id: "win_back", label: "Win back lapsed members", built: true, note: "Invite members who have drifted away to a class that suits their usual studio, day and time." },
  { id: "intro_conversion", label: "Convert intro-offer members", built: false, note: "Not built yet. The intro-offer evaluation job is not implemented." },
  { id: "referral", label: "Referrals", built: false, note: "Not built yet (planned for a later phase)." },
  { id: "last_minute_vacancy", label: "Fill a freed spot", built: true, automatic: true, note: "Created automatically when a late cancellation or call-in leaves a spot: members who might take it are offered bonus stamps." },
  { id: "custom", label: "Custom", built: false, note: "Not built yet. Recipient building is only implemented for the two objectives above." },
] as const;

const uuid = z.string().uuid();

export const newCampaignSchema = z.object({
  name: z.string().trim().min(3, "Give the campaign a name of at least 3 characters").max(120, "At most 120 characters"),
  objective: z.enum(["quiet_class", "win_back"], { error: "Choose an objective that is built" }),
  /** Win-back only: empty means every studio the creator may manage. Quiet-class always uses the class's own studio. */
  locationIds: z.array(uuid).max(50),
  channels: z.array(z.enum(["email", "sms"])).min(1, "Choose at least one channel").max(2),
  holdoutPct: z.number({ error: "Holdout must be a number" }).int("Holdout must be a whole number").min(0, "Holdout cannot be negative").max(50, "Holdout cannot exceed 50%"),
  targetClassId: uuid.optional(),
  /** Quiet-class bonus: an integer multiplier (2 = double stamps). Must not exceed the loyalty program's ceiling. */
  bonusMultiplier: z.number({ error: "Bonus must be a number" }).int("Bonus must be a whole number").min(2, "A bonus multiplier is at least 2").max(10, "At most 10").optional(),
  /** Used only for the reward-cost ESTIMATE shown to approvers; it is an assumption, not a prediction. */
  assumedAttendancePct: z.number({ error: "Must be a number" }).int("Whole number").min(1, "At least 1%").max(100, "At most 100%").optional(),
  winBackTrigger: z.enum(WIN_BACK_PRESET_IDS).optional(),
  /** Local date-time in the ORGANIZATION's timezone, "YYYY-MM-DDTHH:mm". Empty = start as soon as approved and queued. */
  scheduledAt: z.string().regex(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})?$/, "Use a valid date and time").optional(),
}).superRefine((v, ctx) => {
  if (v.objective === "quiet_class") {
    if (!v.targetClassId) ctx.addIssue({ code: "custom", path: ["targetClassId"], message: "Choose the class to fill" });
    if (v.bonusMultiplier === undefined) ctx.addIssue({ code: "custom", path: ["bonusMultiplier"], message: "Enter the stamp multiplier (2 = double stamps)" });
    if (v.assumedAttendancePct === undefined) ctx.addIssue({ code: "custom", path: ["assumedAttendancePct"], message: "Enter the assumed attendance rate used for the cost estimate" });
  } else if (!v.winBackTrigger) {
    ctx.addIssue({ code: "custom", path: ["winBackTrigger"], message: "Choose who counts as lapsed" });
  }
});
export type NewCampaignInput = z.infer<typeof newCampaignSchema>;

export const HOLDOUT_EXPLANATION =
  "A holdout is a random group of otherwise-eligible members who are deliberately NOT messaged. Comparing what they do with what the messaged members do is the only way to estimate how many bookings the campaign actually caused, as opposed to bookings that would have happened anyway. 0% switches the measurement off.";
