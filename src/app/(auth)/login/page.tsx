import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { getAuthMode } from "@/config/env";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { getStaffSession } from "@/lib/auth/session";
import { demoSignIn } from "@/lib/auth/actions";
import { ROLE_LABELS, type Role } from "@/lib/auth/permissions";
import { Badge, Notice } from "@/components/shared/ui";
import { BrandMark } from "@/components/shared/brand-mark";
import { DEFAULT_BRANDING } from "@/config/defaults";
import { SubmitButton } from "@/components/shared/submit-button";
import { SupabaseLoginForm } from "./supabase-form";

export const metadata = { title: "Sign in" };

export default function LoginPage() {
  return (
    <main id="main" className="mx-auto grid min-h-dvh max-w-5xl items-center gap-10 px-6 py-12 md:grid-cols-2">
      <div>
        <BrandMark branding={DEFAULT_BRANDING} className="h-16" />
        <h1 className="mt-4 text-5xl font-extrabold uppercase leading-none tracking-tight text-brand sm:text-6xl">Staff<br />sign in</h1>
        <p className="mt-4 max-w-md text-lg text-muted">Manage loyalty, member retention and class occupancy for {DEFAULT_BRANDING.name}.</p>
      </div>
      <Suspense fallback={<p className="text-muted" role="status">Preparing sign-in…</p>}>
        <LoginPanel />
      </Suspense>
    </main>
  );
}

async function LoginPanel() {
  await connection();
  const mode = getAuthMode();
  if (mode === "disabled") {
    return <Notice tone="bad" title="Sign-in is not configured">This deployment has no authentication provider. An administrator must configure Supabase Auth.</Notice>;
  }
  if (mode === "supabase") {
    if (await getStaffSession()) redirect("/dashboard");
    return <SupabaseLoginForm />;
  }
  await ensureDemoReady();
  if (await getStaffSession()) redirect("/dashboard");
  const db = await getDb();
  const { rows } = await db.query<{ id: string; full_name: string; role: Role; org: string }>(
    `select u.id, u.full_name, m.role, o.name as org from staff_users u
       join organization_memberships m on m.user_id = u.id join organizations o on o.id = m.organization_id
      where u.is_demo order by (select rank from staff_roles r where r.role = m.role) desc`);
  return (
    <div className="space-y-4">
      <Notice tone="warn" title="Demonstration mode">
        No authentication provider is configured, so you can sign in as a seeded <strong>demo</strong> account. All data is synthetic. This screen appears only on demonstration deployments and disappears once real sign-in is configured.
      </Notice>
      {rows.length === 0 && (
        <Notice tone="bad" title="The demonstration data has not been created">
          The demo database is empty and this deployment is not allowed to create it. An administrator must set <code>ALLOW_DEMO_RESET=true</code> in the deployment&apos;s environment variables and redeploy. (Never set it on a deployment that holds real data.)
        </Notice>
      )}
      <ul className="space-y-3">
        {rows.map((u) => (
          <li key={u.id} className="rounded-2xl border border-line bg-card p-4 shadow-sm">
            <form action={demoSignIn} className="flex items-center justify-between gap-3">
              <input type="hidden" name="userId" value={u.id} />
              <div>
                <p className="font-bold">{u.full_name}</p>
                <Badge tone="brand">{ROLE_LABELS[u.role]}</Badge>
              </div>
              <SubmitButton pendingLabel="Signing in…">Sign in</SubmitButton>
            </form>
          </li>
        ))}
      </ul>
    </div>
  );
}
