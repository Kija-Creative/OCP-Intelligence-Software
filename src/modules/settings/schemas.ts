import { z } from "zod";
import { safeLogoUrl } from "@/lib/security/urls";

/**
 * Validation schemas for organization settings. Pure (no I/O, no server-only imports) so the very
 * same rules run in the browser form (instant feedback) and on the server (the real check).
 */

const HEX = /^#[0-9a-fA-F]{6}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
// A bare hostname such as "oakcliffpilates.com": no scheme, path, port or wildcard.
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const httpsUrl = z.string().trim().max(500, "Too long").refine((v) => {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}, "Must be a full https:// address without a username or password");
/** Empty string = not set. */
const optionalHttpsUrl = z.union([z.literal(""), httpsUrl]);
const logoRef = z.union([z.literal(""), z.string().trim().max(500).refine((v) => safeLogoUrl(v) !== null,
  "Use /brand/your-logo.svg (a file in the app's public/brand folder) or a full https:// address ending in an image file type")]);
const color = z.string().trim().regex(HEX, "Use a 6-digit hex colour such as #1b3a2f");
const clock = z.string().trim().regex(CLOCK, "Use 24-hour HH:MM, for example 21:00");
const nonNegInt = (max: number, what: string) => z.number({ error: `${what} must be a number` }).int(`${what} must be a whole number`).min(0, `${what} cannot be negative`).max(max, `${what} is unreasonably large`);
const posInt = (min: number, max: number, what: string) => z.number({ error: `${what} must be a number` }).int(`${what} must be a whole number`).min(min, `${what} must be at least ${min}`).max(max, `${what} must be at most ${max}`);
const unit = (what: string) => z.number({ error: `${what} must be a number` }).min(0, `${what} cannot be below 0`).max(1, `${what} cannot be above 1`);

// ---------------------------------------------------------------- branding
export const brandingSchema = z.object({
  name: z.string().trim().min(1, "Enter the business name").max(80),
  shortName: z.string().trim().min(1, "Enter a short name").max(12, "At most 12 characters"),
  supportEmail: z.string().trim().email("Enter a valid email address").max(200),
  logoUrl: logoRef.optional(), // omitted = keep the stored logo (merge semantics: nothing you do not send is overwritten)
  scheduleUrl: optionalHttpsUrl,
  membershipUrl: optionalHttpsUrl,
  termsUrl: optionalHttpsUrl,
  primaryColor: color,
  accentColor: color,
  inkColor: color,
});
export type BrandingInput = z.infer<typeof brandingSchema>;

// ---------------------------------------------------------------- retention
export const WEIGHT_SUM_TOLERANCE = 0.0005;

export const retentionSchema = z.object({
  recentWindowDays: posInt(7, 120, "Recent window"),
  baselineWindowDays: posInt(7, 120, "Baseline window"),
  minHistoryClasses: posInt(1, 50, "Minimum history"),
  newMemberDays: posInt(0, 180, "New-member period"),
  weights: z.object({
    recency: unit("Recency weight"),
    cadenceDecline: unit("Cadence-decline weight"),
    absoluteInactivity: unit("Inactivity weight"),
    cancellations: unit("Cancellations weight"),
  }),
  upcomingBookingCredit: posInt(0, 100, "Upcoming-booking credit"),
  declineFullAt: z.number({ error: "Full-decline point must be a number" }).gt(0, "Must be above 0").max(1, "Must be at most 1"),
  thresholds: z.object({
    declining: posInt(1, 100, "Declining threshold"),
    atRisk: posInt(1, 100, "At-risk threshold"),
    inactiveDays: posInt(1, 365, "Inactive days"),
  }),
  gapRatio: z.object({
    zeroAt: z.number({ error: "Gap ratio must be a number" }).min(0).max(20),
    fullAt: z.number({ error: "Gap ratio must be a number" }).min(0).max(50),
  }),
}).superRefine((v, ctx) => {
  const sum = v.weights.recency + v.weights.cadenceDecline + v.weights.absoluteInactivity + v.weights.cancellations;
  if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE)
    ctx.addIssue({ code: "custom", path: ["weights", "recency"], message: `Weights must add up to exactly 1 (they add up to ${Math.round(sum * 1000) / 1000})` });
  if (v.thresholds.declining >= v.thresholds.atRisk)
    ctx.addIssue({ code: "custom", path: ["thresholds", "atRisk"], message: "The at-risk threshold must be higher than the declining threshold" });
  if (v.gapRatio.fullAt <= v.gapRatio.zeroAt)
    ctx.addIssue({ code: "custom", path: ["gapRatio", "fullAt"], message: "The full-score gap ratio must be larger than the zero-score gap ratio" });
});
export type RetentionInput = z.infer<typeof retentionSchema>;

// ---------------------------------------------------------------- occupancy
export const occupancySchema = z.object({
  lowOccupancyThreshold: unit("Low-occupancy threshold").refine((v) => v > 0, "Must be above 0"),
  targetOccupancy: unit("Target occupancy").refine((v) => v > 0, "Must be above 0"),
  evaluateHoursBefore: z.array(z.number({ error: "Each evaluation time must be a number of hours" }).min(1, "At least 1 hour").max(168, "At most 168 hours (7 days)"))
    .min(1, "Enter at least one time").max(6, "At most 6 evaluation times"),
  minNoticeHours: z.number({ error: "Notice must be a number" }).min(0, "Cannot be negative").max(72, "At most 72 hours"),
  minOpenSpots: posInt(1, 50, "Minimum open spots"),
  maxRecipientsPerClass: posInt(1, 500, "Maximum recipients per class"),
  bonusMultiplier: posInt(2, 10, "Bonus multiplier"),
  // omitted = keep the stored values (merge semantics: nothing you do not send is overwritten)
  freedSpot: z.object({
    enabled: z.boolean(),
    maxHoursBeforeStart: z.number({ error: "Hours must be a number" }).min(1, "At least 1 hour").max(72, "At most 72 hours"),
    minNoticeHours: z.number({ error: "Notice must be a number" }).min(0, "Cannot be negative").max(24, "At most 24 hours"),
    bonusMultiplier: posInt(2, 10, "Freed-spot bonus multiplier"),
    autoSend: z.boolean(),
    waveSize: posInt(1, 10, "Group size"),
    waveMinutes: z.number({ error: "Minutes must be a number" }).min(5, "At least 5 minutes").max(120, "At most 120 minutes"),
  }).optional(),
}).superRefine((v, ctx) => {
  if (v.lowOccupancyThreshold > v.targetOccupancy)
    ctx.addIssue({ code: "custom", path: ["targetOccupancy"], message: "Target occupancy cannot be below the low-occupancy threshold" });
  if (v.freedSpot && v.freedSpot.minNoticeHours >= v.freedSpot.maxHoursBeforeStart)
    ctx.addIssue({ code: "custom", path: ["freedSpot", "minNoticeHours"], message: "Must be shorter than the short-notice window" });
});
export type OccupancyInput = z.infer<typeof occupancySchema>;

// ---------------------------------------------------------------- messaging
export const messagingSchema = z.object({
  quietHours: z.object({ start: clock, end: clock }),
  promotionalMaxPer24h: posInt(1, 10, "24-hour cap"),
  promotionalMaxPer7d: posInt(1, 50, "7-day cap"),
  contactCooldownHours: posInt(0, 168, "Cooldown"),
  allowedLinkHosts: z.array(z.string().trim().toLowerCase().regex(HOST, "Use a bare host name such as oakcliffpilates.com (no https://, path or port)"))
    .min(1, "Allow at least one link host").max(20, "At most 20 hosts"),
  business: z.object({
    name: z.string().trim().min(1, "Enter the business name").max(120),
    supportEmail: z.string().trim().email("Enter a valid email address").max(200),
    mailingAddress: z.string().trim().min(10, "Enter the full postal address required in marketing messages").max(300),
  }),
}).superRefine((v, ctx) => {
  if (v.quietHours.start === v.quietHours.end)
    ctx.addIssue({ code: "custom", path: ["quietHours", "end"], message: "Quiet hours need different start and end times" });
  if (v.promotionalMaxPer7d < v.promotionalMaxPer24h)
    ctx.addIssue({ code: "custom", path: ["promotionalMaxPer7d"], message: "The 7-day cap cannot be lower than the 24-hour cap" });
});
export type MessagingInput = z.infer<typeof messagingSchema>;

// ---------------------------------------------------------------- costs (integer cents)
export const costsSchema = z.object({
  smsUnitCostCents: nonNegInt(10_000, "SMS cost"),
  emailUnitCostCents: nonNegInt(10_000, "Email cost"),
  rewardCosts: z.object({
    gripSocksCostCents: nonNegInt(1_000_000, "Grip socks cost"),
    gripSocksRetailCents: nonNegInt(1_000_000, "Grip socks retail value"),
    guestPassOpportunityCents: nonNegInt(1_000_000, "Guest pass cost"),
    complimentaryClassOpportunityCents: nonNegInt(1_000_000, "Complimentary class cost"),
  }),
  variableCostPerAttendanceCents: nonNegInt(1_000_000, "Variable cost per attendance"),
});
export type CostsInput = z.infer<typeof costsSchema>;

// ---------------------------------------------------------------- budget + sending switch
export const budgetSchema = z.object({ budgetCents: nonNegInt(100_000_000, "Budget") });
export const budgetExceptionSchema = z.object({ exceptionCents: nonNegInt(100_000_000, "Exception") });
export const sendingSchema = z.object({ enabled: z.boolean() });

// ---------------------------------------------------------------- templates
export const TEMPLATE_CHANNELS = ["email", "sms"] as const;
export const templateVersionSchema = z.object({
  key: z.string().trim().regex(/^[a-z][a-z0-9_]{1,48}$/, "Invalid template key"),
  channel: z.enum(TEMPLATE_CHANNELS),
  subject: z.string().max(200, "Subject is too long").optional(),
  body: z.string().trim().min(10, "The message is too short").max(2000, "The message is too long"),
});
export type TemplateVersionInput = z.infer<typeof templateVersionSchema>;
