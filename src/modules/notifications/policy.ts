import type { MessagingConfig } from "@/config/defaults";
import { localParts } from "@/lib/time";

/**
 * Pure send-policy rules. No I/O. A promotional message may only be sent when EVERY
 * rule passes; transactional messages bypass marketing consent and frequency caps but
 * still honour hard suppressions (bounces / complaints).
 */

export type Channel = "email" | "sms" | "wallet" | "in_app";
export type MessageKind = "promotional" | "transactional";
export type ConsentStatus = "opted_in" | "opted_out" | "unknown";

export type BlockReason =
  | "no_contact_address"
  | "no_promotional_consent"
  | "suppressed"
  | "frequency_24h"
  | "frequency_7d"
  | "contact_cooldown"
  | "quiet_hours";

export interface PolicyInput {
  channel: Channel;
  kind: MessageKind;
  hasAddress: boolean;
  consent: ConsentStatus;
  suppressed: boolean;
  /** Timestamps of promotional messages already sent/queued to this member. */
  recentPromotional: Date[];
  now: Date;
  tz: string;
  cfg: Pick<MessagingConfig, "quietHours" | "promotionalMaxPer24h" | "promotionalMaxPer7d" | "contactCooldownHours">;
}

const HOUR = 3_600_000;

export function parseClock(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
}

/** True when `now` falls in the quiet window (which may wrap past midnight), in org-local time. */
export function inQuietHours(now: Date, tz: string, q: { start: string; end: string }): boolean {
  const p = localParts(now, tz);
  const mins = p.hour * 60 + p.minute;
  const s = parseClock(q.start);
  const e = parseClock(q.end);
  return s === e ? false : s < e ? mins >= s && mins < e : mins >= s || mins < e;
}

/** Next instant (>= now, minute resolution) outside quiet hours. */
export function nextAllowedSendTime(now: Date, tz: string, q: { start: string; end: string }): Date {
  let t = new Date(Math.ceil(now.getTime() / 60_000) * 60_000);
  for (let i = 0; i < 24 * 60 && inQuietHours(t, tz, q); i++) t = new Date(t.getTime() + 60_000);
  return t;
}

/** Hard blocks only (everything except quiet hours, which just delays delivery). */
export function evaluateSendPolicy(i: PolicyInput): { allowed: boolean; reasons: BlockReason[]; deferUntil: Date | null } {
  const reasons: BlockReason[] = [];
  if (!i.hasAddress) reasons.push("no_contact_address");
  if (i.suppressed) reasons.push("suppressed");

  if (i.kind === "promotional") {
    // A booking email address or phone number is NOT marketing consent: only explicit opt-in counts.
    if (i.consent !== "opted_in") reasons.push("no_promotional_consent");
    const t = i.now.getTime();
    const in24 = i.recentPromotional.filter((d) => t - d.getTime() < 24 * HOUR).length;
    const in7d = i.recentPromotional.filter((d) => t - d.getTime() < 7 * 24 * HOUR).length;
    if (in24 >= i.cfg.promotionalMaxPer24h) reasons.push("frequency_24h");
    if (in7d >= i.cfg.promotionalMaxPer7d) reasons.push("frequency_7d");
    const last = i.recentPromotional.reduce((m, d) => Math.max(m, d.getTime()), 0);
    if (last && t - last < i.cfg.contactCooldownHours * HOUR && !reasons.includes("frequency_24h")) reasons.push("contact_cooldown");
  }

  // Promotional messages and SMS respect local quiet hours by deferring, not dropping.
  const quiet = (i.kind === "promotional" || i.channel === "sms") && i.kind !== "transactional"
    ? inQuietHours(i.now, i.tz, i.cfg.quietHours) : false;
  return {
    allowed: reasons.length === 0,
    reasons,
    deferUntil: quiet && reasons.length === 0 ? nextAllowedSendTime(i.now, i.tz, i.cfg.quietHours) : null,
  };
}
