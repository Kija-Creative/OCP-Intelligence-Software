import { staffContext } from "@/lib/context";
import { formatLocal } from "@/lib/time";
import { Badge, Card, ErrorState, ModeBadge, Notice, PageHeader, tableClass } from "@/components/shared/ui";
import { safeLoad } from "@/components/campaigns/safe-load";
import { resolveProviders } from "@/modules/notifications/resolve";
import { walletCapabilities } from "@/modules/wallet/capabilities";
import { ScrollRegion } from "@/components/shared/scroll-region";
import {
  buildIntegrationBoard, loadConnectionRows, loadCredentialPresence, platformEnv, type EffectiveMode, type EnvPresence, type ProviderBoardEntry,
} from "@/modules/settings/integrations";

export const metadata = { title: "Integrations" };

function ModeLabel({ mode }: { mode: EffectiveMode }) {
  return mode === "manual" ? <Badge tone="neutral">MANUAL</Badge> : <ModeBadge mode={mode} />;
}

function EnvRow({ e }: { e: EnvPresence }) {
  const good = e.kind === "flag" ? e.enabled : e.set;
  const text = e.kind === "flag" ? (e.enabled ? "On" : e.set ? "Off" : "Not set") : e.set ? "Set" : "Not set";
  return (
    <tr>
      <td className={tableClass.td}><code className="break-all">{e.name}</code></td>
      <td className={tableClass.td}>{e.kind === "secret" ? "secret" : e.kind === "flag" ? "switch" : "setting"}</td>
      <td className={tableClass.td}><Badge tone={good ? "good" : "neutral"}>{text}</Badge></td>
    </tr>
  );
}

function EnvTable({ env, label }: { env: EnvPresence[]; label: string }) {
  if (env.length === 0) return <p className="text-sm text-muted">No environment variables are involved.</p>;
  return (
    <ScrollRegion className={tableClass.wrap}>
      <table className={tableClass.table + " min-w-[420px]"}>
        <caption className="sr-only">{label}: environment variables and whether they are set (values are never shown)</caption>
        <thead><tr>{["Variable", "Kind", "State"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
        <tbody>{env.map((e) => <EnvRow key={e.name} e={e} />)}</tbody>
      </table>
    </ScrollRegion>
  );
}

function ProviderCard({ p, tz }: { p: ProviderBoardEntry; tz: string }) {
  const mismatch = p.stored?.mode === "live" && p.effectiveMode !== "live";
  return (
    <Card title={<span className="flex flex-wrap items-center gap-2">{p.label} <ModeLabel mode={p.effectiveMode} />{p.liveUnverified && <ModeBadge mode="unverified" />}</span>}>
      <div className="space-y-3">
        <p className="text-[15px]">{p.purpose}</p>
        <p className="text-[15px] font-semibold">{p.summary}</p>
        {mismatch && <Notice tone="warn" title="The saved connection says “live”, but this build is not using it live">The saved record is not what the running system does. The mode badge above is the one to trust.</Notice>}
        <dl className="grid gap-x-6 gap-y-1 text-[15px] sm:grid-cols-2">
          <div><dt className="text-sm text-muted">Saved connection</dt><dd>{p.stored ? <>mode <strong>{p.stored.mode}</strong>, status <strong>{p.stored.status}</strong></> : <span className="text-muted">No record</span>}</dd></div>
          <div><dt className="text-sm text-muted">Last health check</dt><dd>{p.stored?.lastHealthAt ? formatLocal(p.stored.lastHealthAt, tz) : <span className="text-muted">Never</span>}{p.stored?.note ? <span className="text-muted"> · {p.stored.note}</span> : null}</dd></div>
          <div><dt className="text-sm text-muted">Credentials stored</dt><dd>{p.credentialsStored ? "Yes (encrypted; never displayed)" : "No"}</dd></div>
        </dl>
        {p.env.length > 0 && <details>
          <summary className="min-h-11 cursor-pointer py-2 font-semibold text-brand">Environment variables ({p.env.filter((e) => (e.kind === "flag" ? e.enabled : e.set)).length} of {p.env.length} ready)</summary>
          <EnvTable env={p.env} label={p.label} />
        </details>}
        {p.requiredToGoLive.length > 0 && (
          <div>
            <p className="text-sm font-semibold uppercase tracking-wide text-muted">Still required to go live</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-[15px]">{p.requiredToGoLive.map((r) => <li key={r}>{r}</li>)}</ul>
          </div>
        )}
      </div>
    </Card>
  );
}

const ARKETA_RESOURCES: { resource: string; need: string; status: "partial" | "unverified" }[] = [
  { resource: "Classes (schedule)", need: "Upcoming and past classes, capacity, studio, instructor", status: "partial" },
  { resource: "Reservations / bookings", need: "Who booked which class and when", status: "unverified" },
  { resource: "Attendance / check-ins", need: "Verified check-ins that earn loyalty stamps", status: "unverified" },
  { resource: "Clients / members", need: "Names, contact details, joined date", status: "unverified" },
  { resource: "Memberships", need: "Membership type, status, credits remaining", status: "unverified" },
  { resource: "Purchases", need: "Paid sales for revenue reporting", status: "unverified" },
  { resource: "Referrals", need: "Referral links and outcomes", status: "unverified" },
];

export default async function IntegrationsPage() {
  const ctx = await staffContext("integrations.manage");
  const data = await safeLoad("integrations", async () => {
    const rows = await ctx.run((tx) => loadConnectionRows(tx, ctx.org.id));
    const credentialsStored = await loadCredentialPresence(ctx.db, ctx.org.id); // booleans only
    const providers = await resolveProviders(ctx.db, ctx.org.id);
    const wallet = walletCapabilities();
    return buildIntegrationBoard({
      rows, credentialsStored, env: process.env,
      runtime: { email: providers.email.mode, sms: providers.sms.mode, appleWallet: wallet.apple.mode, googleWallet: wallet.google.mode },
    });
  });
  if (!data) return (<><PageHeader title="Integrations" /><ErrorState title="Integrations could not be loaded">Please reload the page.</ErrorState></>);
  const platform = platformEnv(process.env);

  return (
    <>
      <PageHeader title="Integrations" subtitle="What is connected, what is only a mock, and exactly what is missing to go live. This page is read-only: it never shows a secret and cannot change credentials." />
      <div className="space-y-6">
        <Notice tone="info" title="How to read the mode badges">
          <strong>MOCK</strong> means fixtures or an in-memory sink: no external service is contacted. <strong>PREVIEW</strong> means a design preview, not a working pass. <strong>LIVE</strong> means a real adapter is selected; it is always accompanied by <strong>UNVERIFIED</strong> until it has been exercised against the real service. The badge reflects what this running build would actually do, not just what a database row says.
        </Notice>

        <div className="grid gap-6 xl:grid-cols-2">{data.map((p) => <ProviderCard key={p.provider} p={p} tz={ctx.org.tz} />)}</div>

        <Card title="Arketa field mapping">
          <Notice tone="bad" title="UNVERIFIED: the official Arketa OpenAPI document could not be retrieved">
            The build environment could not reach Arketa&apos;s documentation, so only three things are taken from the product specification: the <strong>base URL</strong>, <strong>bearer-token authentication</strong> and the <strong>read of classes</strong> (<code>classes?limit=</code>). Every other route, response field, status value, pagination parameter and identifier is <strong>UNVERIFIED</strong>. Nothing is guessed: until an authorised person supplies and checks the mapping against the official spec, those resources are skipped with a visible reason. See INTEGRATIONS.md for the full list.
          </Notice>
          <ScrollRegion className={tableClass.wrap + " mt-4"}>
            <table className={tableClass.table}>
              <caption className="sr-only">Arketa resources and their verification status</caption>
              <thead><tr>{["Resource", "What this product needs it for", "Status"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
              <tbody>
                {ARKETA_RESOURCES.map((r) => (
                  <tr key={r.resource}>
                    <td className={tableClass.td + " font-semibold"}>{r.resource}</td>
                    <td className={tableClass.td}>{r.need}</td>
                    <td className={tableClass.td}>{r.status === "partial" ? <><Badge tone="warn">Route from product spec</Badge> <Badge tone="bad">Fields UNVERIFIED</Badge></> : <Badge tone="bad">UNVERIFIED</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
          <p className="mt-3 text-sm text-muted">Arketa remains the system of record and has no sandbox: this product only ever issues read-only requests to it, and only when live reads are explicitly enabled.</p>
        </Card>

        <Card title="Platform settings">
          <p className="mb-3 text-sm text-muted">Environment variables shared by the whole deployment. Only whether each is set is shown.</p>
          <EnvTable env={platform} label="Platform" />
          <p className="mt-3 text-sm text-muted">Live promotional messaging needs <strong>all</strong> of: the <code>MESSAGING_ENABLED</code> switch, a provider connection recorded as live and connected with its credentials, and the organization&apos;s own promotional sending switch (Settings).</p>
        </Card>
      </div>
    </>
  );
}
