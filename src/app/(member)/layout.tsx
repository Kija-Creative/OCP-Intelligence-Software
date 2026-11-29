import { Suspense, type ReactNode } from "react";
import Link from "next/link";
import { LogOut } from "lucide-react";
import { getDb } from "@/lib/database";
import { loadOrgView } from "@/lib/context";
import { getMemberSession } from "@/lib/auth/session";
import { DEFAULT_BRANDING } from "@/config/defaults";
import { isDemoData } from "@/config/env";
import { Badge } from "@/components/shared/ui";
import { BrandMark } from "@/components/shared/brand-mark";
import { MemberNav } from "@/components/member/bottom-nav";
import { brandVars } from "@/components/member/branding";
import { signOutMember } from "./member/actions";

/**
 * Mobile-first member shell (390px is the design target). It reads the session softly: the signed-out
 * and secure-link pages share this layout, so it must render for anonymous visitors too. Pages call
 * memberContext(), which is what actually requires (and redirects without) a session.
 */
export default function MemberLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div className="grid min-h-dvh place-items-center bg-paper px-4 text-lg font-semibold text-muted" role="status">Loading your card…</div>}>
      <Shell>{children}</Shell>
    </Suspense>
  );
}

async function Shell({ children }: { children: ReactNode }) {
  const session = await getMemberSession();
  const org = session ? await loadOrgView(await getDb(), session.orgId) : null;
  const branding = org?.branding ?? DEFAULT_BRANDING;
  const demo = isDemoData() || Boolean(org?.isDemo);
  return (
    <div style={brandVars(branding)} className="min-h-dvh bg-paper pb-24">
      <header className="no-print sticky top-0 z-30 bg-brand text-white shadow-sm">
        <div className="mx-auto flex min-h-14 max-w-xl items-center justify-between gap-2 px-4">
          <Link href={session ? "/member" : "/member/signed-out"} className="flex min-w-0 items-center gap-2 truncate text-xl font-extrabold uppercase tracking-tight">
            <BrandMark branding={branding} onDark className="h-8" /><span className="text-accent">Card</span>
          </Link>
          <div className="flex shrink-0 items-center gap-2">
            {demo && <Badge tone="warn" title="All members, classes and figures in this portal are synthetic">DEMO DATA</Badge>}
            {session && (
              <form action={signOutMember}>
                <button type="submit" className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-base font-semibold text-white/90 hover:bg-white/10">
                  <LogOut aria-hidden className="h-5 w-5" />Sign out
                </button>
              </form>
            )}
          </div>
        </div>
      </header>
      <main id="main" className="mx-auto w-full max-w-xl px-4 py-5">{children}</main>
      {session && <MemberNav />}
    </div>
  );
}
