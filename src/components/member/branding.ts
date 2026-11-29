import type { CSSProperties } from "react";
import { DEFAULT_BRANDING, type OrgBranding } from "@/config/defaults";

/**
 * Organization branding -> CSS custom properties for the member portal and the public enrollment page.
 * Colours come from tenant configuration, so they are validated (strict #rrggbb: no CSS injection) and
 * adjusted for legibility: the primary colour is darkened until white text on it reaches 4.5:1, and the
 * text colour used on the accent is chosen automatically.
 */
const HEX = /^#[0-9a-f]{6}$/i;

export const safeColor = (c: string | null | undefined, fallback: string): string => (c && HEX.test(c) ? c.toLowerCase() : fallback);

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const toHex = (v: number[]) => `#${v.map((x) => Math.round(x).toString(16).padStart(2, "0")).join("")}`;

/** Darkens `hex` in small steps until it contrasts with white at `min`. */
export function darkenForWhiteText(hex: string, min = 4.5): string {
  let c = hex;
  for (let i = 0; i < 30 && contrastRatio(c, "#ffffff") < min; i++) c = toHex(rgb(c).map((v) => v * 0.9));
  return c;
}

/** Black-ish or white, whichever reads better on `bg`. */
export const readableInk = (bg: string): string => (contrastRatio(bg, "#0f1713") >= contrastRatio(bg, "#ffffff") ? "#0f1713" : "#ffffff");

export type BrandVars = CSSProperties & Record<`--${string}`, string>;

export function brandVars(branding: Pick<OrgBranding, "primaryColor" | "accentColor" | "inkColor"> | null | undefined): BrandVars {
  const brand = darkenForWhiteText(safeColor(branding?.primaryColor, DEFAULT_BRANDING.primaryColor));
  const accent = safeColor(branding?.accentColor, DEFAULT_BRANDING.accentColor);
  const ink = safeColor(branding?.inkColor, DEFAULT_BRANDING.inkColor);
  return {
    "--brand": brand,
    "--brand-2": `color-mix(in srgb, ${brand} 82%, white)`,
    "--accent": accent,
    "--accent-ink": readableInk(accent),
    "--ink": ink,
  };
}
