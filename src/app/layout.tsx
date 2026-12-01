import type { Metadata, Viewport } from "next";
import { DEFAULT_BRANDING } from "@/config/defaults";
import "./globals.css";

export const metadata: Metadata = {
  // Client-facing titles use the studio's own name; the internal product name is not shown to clients.
  title: { default: DEFAULT_BRANDING.name, template: `%s · ${DEFAULT_BRANDING.name}` },
  description: `${DEFAULT_BRANDING.name}: your loyalty card, rewards and class updates.`,
  // Private product: dashboards are not indexed. Public enrollment pages opt back in explicitly.
  robots: { index: false, follow: false },
};

/**
 * Vercel function time limit for every page. A demonstration deployment (no Supabase) seeds its in-memory database on the
 * first request (~30-35 s); Vercel's default of 10 s on a Hobby project would end that request with a 504. 60 s is the
 * ceiling on every plan, and costs nothing when requests are fast.
 */
export const maxDuration = 60;

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#1b3a2f" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-dvh">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:font-bold">
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
