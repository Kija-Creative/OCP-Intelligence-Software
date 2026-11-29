/**
 * Validates URLs we embed in member-facing messages or redirect to. Only https URLs
 * on an organization's verified allow-list are accepted; deep links are never invented.
 */
export function isAllowedBookingUrl(raw: string | null | undefined, allowedHosts: string[]): boolean {
  if (!raw) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return allowedHosts.some((h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`));
}

/** Same-site relative paths only (no protocol-relative or backslash tricks). */
export function safeRedirectPath(raw: string | null | undefined, fallback = "/"): string {
  if (!raw) return fallback;
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || /[\r\n]/.test(raw)) return fallback;
  return raw;
}

/** Appends UTM-style campaign parameters to a verified URL. */
export function withCampaignParams(url: string, params: { campaignId: string; recipientId?: string }): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", "ocp-intelligence");
  u.searchParams.set("utm_medium", "message");
  u.searchParams.set("utm_campaign", params.campaignId);
  if (params.recipientId) u.searchParams.set("utm_content", params.recipientId);
  return u.toString();
}
