import { Suspense, type ReactNode } from "react";
import { staffContext } from "@/lib/context";
import { hasPermission, ROLE_LABELS, type Permission } from "@/lib/auth/permissions";
import { signOut } from "@/lib/auth/actions";
import { NavLinks, type NavItem } from "@/components/dashboard/nav";
import { Badge } from "@/components/shared/ui";
import { BrandMark } from "@/components/shared/brand-mark";
import { SubmitButton } from "@/components/shared/submit-button";

/**
 * Every item is shown only if the role could open it, but hiding a link is a convenience:
 * each page and action re-checks permissions server-side and the database enforces RLS.
 */
const NAV: (NavItem & { perm: Permission })[] = [
  { href: "/dashboard", label: "Overview", perm: "reports.view" },
  { href: "/dashboard/studios", label: "Studios", perm: "reports.view" },
  { href: "/dashboard/classes", label: "Classes", perm: "reports.view" },
  { href: "/dashboard/members", label: "Members", perm: "members.view" },
  { href: "/dashboard/retention", label: "Retention", perm: "reports.view" },
  { href: "/dashboard/loyalty", label: "Loyalty", perm: "reports.view" },
  { href: "/dashboard/rewards", label: "Rewards", perm: "rewards.redeem" },
  { href: "/dashboard/campaigns", label: "Campaigns", perm: "reports.view" },
  { href: "/dashboard/automations", label: "Automations", perm: "reports.view" },
  { href: "/dashboard/templates", label: "Templates", perm: "settings.manage" },
  { href: "/dashboard/referrals", label: "Referrals", perm: "reports.view" },
  { href: "/dashboard/revenue", label: "Revenue", perm: "reports.view" },
  { href: "/dashboard/integrations", label: "Integrations", perm: "integrations.manage" },
  { href: "/dashboard/reports", label: "Reports", perm: "reports.view" },
  { href: "/dashboard/settings", label: "Settings", perm: "settings.manage" },
];

export default function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div className="grid min-h-dvh place-items-center text-muted" role="status">Loading dashboard… (the first visit also prepares the demonstration dataset)</div>}>
      <Shell>{children}</Shell>
    </Suspense>
  );
}

async function Shell({ children }: { children: ReactNode }) {
  const { session, org, isDemoData } = await staffContext();
  const items = NAV.filter((n) => hasPermission(session.role, n.perm));
  // Demonstration tools only exist for synthetic data and only for people allowed to change settings.
  if (isDemoData && org.isDemo && hasPermission(session.role, "settings.manage")) items.push({ href: "/dashboard/demo", label: "Demo tools", perm: "settings.manage" });
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[17rem_1fr]">
      <aside className="no-print bg-brand text-white lg:sticky lg:top-0 lg:h-dvh lg:overflow-y-auto">
        <details className="group lg:hidden">
          <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between px-4 font-extrabold uppercase tracking-wide">
            <span className="flex items-center gap-3"><BrandMark branding={org.branding} onDark className="h-8" /><span className="text-sm font-semibold normal-case tracking-normal text-white/70">Dashboard</span></span><span aria-hidden className="text-2xl group-open:rotate-90">☰</span>
          </summary>
          <div className="px-3 pb-4"><NavLinks items={items} /></div>
        </details>
        <div className="hidden p-4 lg:block">
          <div className="px-3 pb-1 text-2xl leading-none"><BrandMark branding={org.branding} onDark className="h-12" /></div>
          <p className="px-3 pb-5 pt-2 text-sm font-semibold uppercase tracking-[0.2em] text-white/60">Studio dashboard</p>
          <NavLinks items={items} />
        </div>
      </aside>
      <div className="min-w-0">
        <header className="no-print flex flex-wrap items-center justify-between gap-3 border-b border-line bg-card px-4 py-3 sm:px-8">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold">{org.name}</span>
            {isDemoData && <Badge tone="warn" title="All members, classes and figures are synthetic">DEMONSTRATION DATA</Badge>}
          </div>
          <div className="flex items-center gap-3">
            <div className="text-right text-sm leading-tight"><p className="font-semibold">{session.name}</p><p className="text-muted">{ROLE_LABELS[session.role]}</p></div>
            <form action={signOut}><SubmitButton variant="secondary" pendingLabel="Signing out…">Sign out</SubmitButton></form>
          </div>
        </header>
        <main id="main" className="px-4 py-6 sm:px-8 sm:py-8">{children}</main>
      </div>
    </div>
  );
}
