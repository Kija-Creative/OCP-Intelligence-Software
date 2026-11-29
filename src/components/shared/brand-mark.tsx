import { safeLogoUrl } from "@/lib/security/urls";
import type { OrgBranding } from "@/config/defaults";

/**
 * The studio's own identity: its logo when one is configured (Settings → Branding), otherwise its name in
 * plain type. This is deliberately NOT a drawn or approximated logo: until the studio's real logo file is
 * provided, we show the studio name rather than inventing artwork.
 *
 * `onDark` places the logo on a light chip so a dark logo stays legible on the brand-coloured header.
 * The product's internal name never appears in client-facing UI.
 */
export function BrandMark({ branding, onDark = false, className = "h-9" }: { branding: Pick<OrgBranding, "name" | "shortName" | "logoUrl">; onDark?: boolean; className?: string }) {
  const src = safeLogoUrl(branding.logoUrl);
  if (!src) return <span className="font-extrabold uppercase tracking-tight">{branding.shortName}</span>;
  return (
    // A plain <img>: logos are small, may be SVG, and may come from a studio-controlled https host.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={branding.name} className={`${className} w-auto max-w-[12rem] object-contain ${onDark ? "rounded-lg bg-white p-1.5" : ""}`} />
  );
}
