import type { Metadata } from "next";
import type { ReactNode } from "react";

/**
 * Public, unauthenticated unsubscribe pages. Own minimal layout (no dashboard chrome, no navigation).
 * Never indexed, never cached by shared caches, and the token in the address is not leaked in a Referer header.
 */
export const metadata: Metadata = {
  title: "Email preferences",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function PublicLayout({ children }: { children: ReactNode }) {
  return <div className="min-h-dvh px-4 py-10 sm:py-16"><div className="mx-auto w-full max-w-lg">{children}</div></div>;
}
