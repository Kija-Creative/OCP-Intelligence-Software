/**
 * Default engine configuration. Stored per organization in organization_settings
 * (JSONB) and merged over these defaults, so every value is administrator-configurable.
 * These are DEMONSTRATION defaults, not universal rules.
 */

export interface RetentionConfig {
  /** Bumped when weights/thresholds change so snapshots stay interpretable. */
  version: number;
  recentWindowDays: number; // 28
  baselineWindowDays: number; // 28: the window immediately before the recent one
  /** Fewer attended classes than this across both windows = insufficient history. */
  minHistoryClasses: number;
  /** Members who joined fewer than this many days ago are treated as newly enrolled. */
  newMemberDays: number;
  weights: { recency: number; cadenceDecline: number; absoluteInactivity: number; cancellations: number };
  /** Points subtracted when the member has an upcoming eligible booking. */
  upcomingBookingCredit: number;
  /** A drop of this fraction from the member's own baseline rate counts as a full decline (0-1). */
  declineFullAt: number;
  thresholds: { declining: number; atRisk: number; inactiveDays: number };
  /** Gap ratio (days since last / expected gap) mapped to 0 and 100 sub-score points. */
  gapRatio: { zeroAt: number; fullAt: number };
}

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  version: 1,
  recentWindowDays: 28,
  baselineWindowDays: 28,
  minHistoryClasses: 3,
  newMemberDays: 28,
  weights: { recency: 0.45, cadenceDecline: 0.3, absoluteInactivity: 0.15, cancellations: 0.1 },
  upcomingBookingCredit: 25,
  declineFullAt: 0.6,
  thresholds: { declining: 25, atRisk: 60, inactiveDays: 30 },
  gapRatio: { zeroAt: 1, fullAt: 4 },
};

export interface OccupancyConfig {
  /** Classes below this reserved occupancy are "quiet" (0-1). */
  lowOccupancyThreshold: number;
  /** Stop inviting once reserved occupancy reaches this (0-1). */
  targetOccupancy: number;
  /** Hours before start at which quiet classes are evaluated. */
  evaluateHoursBefore: number[];
  /** Never message closer than this many hours before class start. */
  minNoticeHours: number;
  minOpenSpots: number;
  maxRecipientsPerClass: number;
  /** Stamp multiplier suggested for quiet classes. */
  bonusMultiplier: number;
}

export const DEFAULT_OCCUPANCY_CONFIG: OccupancyConfig = {
  lowOccupancyThreshold: 0.6,
  targetOccupancy: 0.8,
  evaluateHoursBefore: [24, 6],
  minNoticeHours: 3,
  minOpenSpots: 2,
  maxRecipientsPerClass: 25,
  bonusMultiplier: 2,
};

export interface MessagingConfig {
  /** Local time window in which promotional messages are NOT sent (HH:MM, org timezone). */
  quietHours: { start: string; end: string };
  promotionalMaxPer24h: number;
  promotionalMaxPer7d: number;
  /** Minimum hours between any two promotional messages to one member. */
  contactCooldownHours: number;
  /** Lower number = higher priority when campaigns compete for the same member. */
  campaignPriority: Record<string, number>;
  /** Hosts a booking/membership link may point to (verified OCP / Arketa pages). */
  allowedLinkHosts: string[];
  business: { name: string; supportEmail: string; mailingAddress: string };
}

export const DEFAULT_MESSAGING_CONFIG: MessagingConfig = {
  quietHours: { start: "21:00", end: "08:00" },
  promotionalMaxPer24h: 1,
  promotionalMaxPer7d: 3,
  contactCooldownHours: 24,
  campaignPriority: {
    last_minute_vacancy: 1,
    quiet_class: 2,
    intro_conversion: 3,
    win_back: 4,
    referral: 5,
    custom: 9,
  },
  allowedLinkHosts: ["oakcliffpilates.com", "arketa.com"],
  business: {
    name: "Oak Cliff Pilates",
    supportEmail: "hello@example.test",
    mailingAddress: "Demo address: replace with the registered business address before go-live",
  },
};

export interface CostConfig {
  /** All amounts are integer cents. Sub-cent per-message costs are rounded up per campaign. */
  smsUnitCostCents: number;
  emailUnitCostCents: number;
  /** Demonstration assumptions: replace with actual acquisition / opportunity costs. */
  rewardCosts: { gripSocksCostCents: number; gripSocksRetailCents: number; guestPassOpportunityCents: number; complimentaryClassOpportunityCents: number };
  /** Variable cost per attended class used for contribution margin (instructor/studio variable). */
  variableCostPerAttendanceCents: number;
}

export const DEFAULT_COST_CONFIG: CostConfig = {
  smsUnitCostCents: 1,
  emailUnitCostCents: 0,
  rewardCosts: {
    gripSocksCostCents: 650,
    gripSocksRetailCents: 1800,
    guestPassOpportunityCents: 1500,
    complimentaryClassOpportunityCents: 1500,
  },
  variableCostPerAttendanceCents: 400,
};

export interface OrgBranding {
  name: string;
  shortName: string;
  primaryColor: string;
  accentColor: string;
  inkColor: string;
  logoUrl: string | null;
  supportEmail: string;
  scheduleUrl: string | null;
  membershipUrl: string | null;
  termsUrl: string | null;
}

export const DEFAULT_BRANDING: OrgBranding = {
  name: "Oak Cliff Pilates",
  shortName: "OCP",
  primaryColor: "#1b3a2f",
  accentColor: "#e8b04a",
  inkColor: "#0f1713",
  logoUrl: process.env.NEXT_PUBLIC_DEFAULT_LOGO || null, // set at build time from public/brand/ocp-logo.* (see next.config.ts)
  supportEmail: "hello@example.test",
  scheduleUrl: null,
  membershipUrl: null,
  termsUrl: null,
};

/** Shallow-per-key merge so partially configured organizations still get safe defaults. */
export function mergeConfig<T extends object>(defaults: T, override: unknown): T {
  if (!override || typeof override !== "object") return defaults;
  const out: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    const d = (defaults as Record<string, unknown>)[k];
    out[k] = d && typeof d === "object" && !Array.isArray(d) && v && typeof v === "object" && !Array.isArray(v)
      ? mergeConfig(d as object, v)
      : v;
  }
  return out as T;
}
