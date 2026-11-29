"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";

export interface NavItem { href: string; label: string }

export function NavLinks({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav aria-label="Primary" className="flex flex-col gap-1">
      {items.map((i) => {
        const active = i.href === "/dashboard" ? path === "/dashboard" : path.startsWith(i.href);
        return (
          <Link key={i.href} href={i.href} aria-current={active ? "page" : undefined}
            className={clsx("rounded-lg px-3 py-2.5 text-base font-semibold transition-colors duration-150",
              active ? "bg-accent text-accent-ink" : "text-white/85 hover:bg-white/10 hover:text-white")}>
            {i.label}
          </Link>
        );
      })}
    </nav>
  );
}
