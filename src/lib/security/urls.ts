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

/**
 * A logo reference we are willing to render in an <img>: a file shipped in this app's public/brand folder
 * (`/brand/<name>.svg|png|webp|jpg`), or an https URL without credentials. Anything else returns null
 * (the UI then shows the studio name instead), so tenant configuration can never inject other schemes or paths.
 */
export function safeLogoUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (/^\/brand\/[A-Za-z0-9._-]+\.(svg|png|webp|jpe?g)$/i.test(v) && !v.includes("..")) return v;
  try {
    const u = new URL(v);
    if (u.protocol === "https:" && !u.username && !u.password && u.hostname.includes(".")) return u.toString();
  } catch {
    /* not a URL */
  }
  return null;
}

/** A logo address an EXTERNAL service (Google Wallet) can fetch: absolute https only. Relative /brand/ files need an https app URL. */
export function publicLogoUrl(raw: string | null | undefined, appUrl: string | null | undefined): string | null {
  const safe = safeLogoUrl(raw);
  if (!safe) return null;
  if (safe.startsWith("https://")) return safe;
  try {
    const base = new URL(appUrl ?? "");
    return base.protocol === "https:" ? new URL(safe, base).toString() : null;
  } catch {
    return null;
  }
}

/** Appends UTM-style campaign parameters to a verified URL. */
export function withCampaignParams(url: string, params: { campaignId: string; recipientId?: string }): string {
  const u = new URL(url);
  u.searchParams.set("utm_source", "ocp");
  u.searchParams.set("utm_medium", "message");
  u.searchParams.set("utm_campaign", params.campaignId);
  if (params.recipientId) u.searchParams.set("utm_content", params.recipientId);
  return u.toString();
}
