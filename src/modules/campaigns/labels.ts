import type { CampaignStatus } from "./service";

/** Plain-English wording for the engine's machine reasons. Pure. */

export const EXCLUSION_LABELS: Record<string, string> = {
  admin_excluded: "Marked do-not-contact by staff",
  membership_unverified: "Membership could not be verified from the booking system",
  membership_frozen: "Membership is frozen",
  membership_inactive: "No active membership",
  no_credits: "No class credits left",
  upcoming_booking: "Already has a class booked",
  already_booked_target: "Already booked into this class",
  canceled_this_class: "Canceled this class (never offered a bonus to take the spot back)",
  schedule_conflict: "Already booked into another class at that time",
  no_time_left: "Not reached before it became too late to book the class",
  no_contact_address: "No email address or phone number on file for the chosen channel(s)",
  no_promotional_consent: "Has not opted in to marketing messages (a booking email is not consent)",
  suppressed: "Address is on the do-not-contact list (unsubscribed, bounced or complained)",
  recently_contacted: "Messaged too recently (contact cooldown)",
  frequency_limit: "Has reached the marketing message limit for the period",
  claimed_by_other_campaign: "Already included in another active campaign",
  no_suitable_class: "No upcoming class matches their usual studio, day or time",
  below_ranking_cutoff: "Eligible, but ranked below the number of invitations this class needs",
  trigger_not_met: "Does not meet the campaign trigger",
  campaign_canceled: "The campaign was canceled before this message was sent",
};

export const SUPPRESSION_LABELS: Record<string, string> = {
  ...EXCLUSION_LABELS,
  frequency_24h: "Daily marketing message limit reached",
  frequency_7d: "Weekly marketing message limit reached",
  contact_cooldown: "Messaged too recently (contact cooldown)",
  live_sending_disabled: "A live provider is connected but promotional sending is not switched on",
  member_not_found: "The member record no longer exists",
  class_not_found: "The class no longer exists",
  class_canceled: "The class was canceled",
  class_started: "The class has already started",
  too_close_to_start: "Too close to the class start time",
  target_reached: "The class has reached its occupancy target",
  not_enough_open_spots: "Too few open spots left",
  class_full: "The class is full",
  class_has_waitlist: "The class has a waitlist: waitlisted members get the spot first",
  already_booked: "The member has booked this class",
  no_verified_link: "No verified booking link is available (never invented)",
  no_template: "No message template found",
  template_variable_missing: "The template needed a value that was not available",
};

export const explainExclusion = (r: string | null | undefined) => (r ? EXCLUSION_LABELS[r] ?? r.replace(/_/g, " ") : "");
export const explainSuppression = (r: string | null | undefined) => (r ? SUPPRESSION_LABELS[r] ?? r.replace(/_/g, " ") : "");

export const STATUS_LABELS: Record<CampaignStatus, string> = {
  draft: "Draft", pending_approval: "Awaiting approval", approved: "Approved", scheduled: "Scheduled", running: "Running",
  paused: "Paused", completed: "Completed", canceled: "Canceled", failed: "Failed",
};
export const STATUS_TONES: Record<CampaignStatus, "neutral" | "good" | "warn" | "bad" | "info" | "accent" | "brand"> = {
  draft: "neutral", pending_approval: "warn", approved: "info", scheduled: "info", running: "good", paused: "warn", completed: "brand", canceled: "neutral", failed: "bad",
};

export const OBJECTIVE_LABELS: Record<string, string> = {
  quiet_class: "Quiet class", win_back: "Win-back", intro_conversion: "Intro conversion", referral: "Referral", last_minute_vacancy: "Freed spot", custom: "Custom",
};

export const CAMPAIGN_STATUSES = Object.keys(STATUS_LABELS) as CampaignStatus[];
