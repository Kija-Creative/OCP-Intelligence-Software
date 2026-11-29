"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { Gift, History, House, Settings, Wallet } from "lucide-react";

const ITEMS = [
  { href: "/member", label: "Card", Icon: House, match: (p: string) => p === "/member" },
  { href: "/member/rewards", label: "Rewards", Icon: Gift, match: (p: string) => p.startsWith("/member/rewards") || p.startsWith("/member/redeem") },
  { href: "/member/history", label: "History", Icon: History, match: (p: string) => p.startsWith("/member/history") },
  { href: "/member/wallet", label: "Wallet", Icon: Wallet, match: (p: string) => p.startsWith("/member/wallet") },
  { href: "/member/preferences", label: "Settings", Icon: Settings, match: (p: string) => p.startsWith("/member/preferences") },
] as const;

/** Thumb-reach tab bar (client component only for the active-page highlight). */
export function MemberNav() {
  const path = usePathname();
  return (
    <nav aria-label="Member" className="no-print fixed inset-x-0 bottom-0 z-30 border-t-2 border-line bg-card pb-[env(safe-area-inset-bottom)]">
      <ul className="mx-auto grid max-w-xl grid-cols-5">
        {ITEMS.map(({ href, label, Icon, match }) => {
          const active = match(path);
          return (
            <li key={href}>
              <Link href={href} aria-current={active ? "page" : undefined}
                className={clsx("flex min-h-16 flex-col items-center justify-center gap-0.5 px-0.5 text-base font-semibold tracking-tight transition-colors duration-150 active:scale-95",
                  active ? "text-brand" : "text-muted hover:text-brand")}>
                <span className={clsx("grid h-8 w-14 place-items-center rounded-full transition-colors duration-150", active ? "bg-accent text-accent-ink" : "")}>
                  <Icon aria-hidden className="h-6 w-6" />
                </span>
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
