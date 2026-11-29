import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "OCP Intelligence", template: "%s · OCP Intelligence" },
  description: "Loyalty, retention and occupancy intelligence for boutique fitness studios.",
  // Private product: dashboards are not indexed. Public enrollment pages opt back in explicitly.
  robots: { index: false, follow: false },
};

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
