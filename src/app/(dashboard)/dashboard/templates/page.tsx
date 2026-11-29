import Link from "next/link";
import { staffContext } from "@/lib/context";
import { formatLocal } from "@/lib/time";
import { Badge, Card, EmptyState, ErrorState, Notice, PageHeader, tableClass } from "@/components/shared/ui";
import { ActionButton, FlashProvider } from "@/components/campaigns/flash";
import { safeLoad } from "@/components/campaigns/safe-load";
import { TemplateEditor } from "@/components/campaigns/template-editor";
import { TEMPLATE_VARIABLES } from "@/modules/notifications/templates";
import { CAMPAIGN_SUPPLIED_VARIABLES, listTemplateGroups, type TemplateGroup } from "@/modules/settings/templates";
import { setTemplateActiveAction } from "./actions";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Templates" };

type SP = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const href = (g: Pick<TemplateGroup, "key" | "channel">) => `/dashboard/templates?key=${g.key}&channel=${g.channel}#editor`;

export default async function TemplatesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await staffContext("settings.manage");
  const sp = await searchParams;
  const groups = await safeLoad("templates", () => ctx.run((tx) => listTemplateGroups(tx, ctx.org.id)));
  if (!groups) return (<><PageHeader title="Templates" /><ErrorState title="Templates could not be loaded">Please reload the page.</ErrorState></>);

  const selected = groups.find((g) => g.key === first(sp.key) && g.channel === first(sp.channel));
  const supplied = [...CAMPAIGN_SUPPLIED_VARIABLES] as string[];
  const other = TEMPLATE_VARIABLES.filter((v) => !supplied.includes(v)) as string[];
  const tz = ctx.org.tz;

  return (
    <>
      <PageHeader
        title="Templates"
        subtitle="Message wording for campaigns. Saving creates a NEW VERSION and keeps the old ones; the engine uses the newest active version of each template."
      />
      <FlashProvider>
        <div className="space-y-6">
          <Notice tone="info" title="What every promotional message carries automatically">
            The business name, mailing address, support email and an unsubscribe link (email) or “Reply STOP” (SMS) are appended to every promotional message. Messages are only sent to members who opted in, outside quiet hours, within frequency limits and with a verified booking link. Editing wording cannot switch any of that off.
          </Notice>

          {groups.length === 0 ? (
            <EmptyState title="No templates">Templates appear once the organization is set up.</EmptyState>
          ) : (
            <ScrollRegion className={tableClass.wrap}>
              <table className={tableClass.table}>
                <caption className="sr-only">Templates by key and channel with the version in use</caption>
                <thead><tr>{["Template", "Channel", "Kind", "In use", "Versions", ""].map((h, i) => <th key={`${h}${i}`} scope="col" className={tableClass.th}>{h || <span className="sr-only">Action</span>}</th>)}</tr></thead>
                <tbody>
                  {groups.map((g) => (
                    <tr key={`${g.key}:${g.channel}`} className={selected && selected.key === g.key && selected.channel === g.channel ? "bg-[#f4f1e8]" : undefined}>
                      <td className={tableClass.td}><span className="font-semibold">{g.name}</span><div className="text-sm text-muted"><code>{g.key}</code></div></td>
                      <td className={tableClass.td}>{g.channel === "sms" ? "SMS" : g.channel === "email" ? "Email" : g.channel}</td>
                      <td className={tableClass.td}><Badge tone={g.kind === "promotional" ? "warn" : "info"} title={g.kind === "promotional" ? "Needs opt-in; subject to quiet hours, frequency caps and the do-not-contact list" : "Service message: bypasses marketing consent but still honours hard suppressions"}>{g.kind}</Badge></td>
                      <td className={tableClass.td}>{g.effective.builtin ? <Badge tone="neutral">Built-in default</Badge> : <Badge tone="good">Version {g.effective.version}</Badge>}</td>
                      <td className={tableClass.td + " tabular-nums"}>{g.versions.length}</td>
                      <td className={tableClass.td}><Link className="inline-flex min-h-11 items-center font-semibold text-brand underline" href={href(g)}>{selected && selected.key === g.key && selected.channel === g.channel ? "Editing" : "Edit"}</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}

          {selected && (
            <section id="editor" aria-labelledby="editor-h" className="scroll-mt-4 space-y-6">
              <Card title={<span id="editor-h">{selected.name} · {selected.channel.toUpperCase()}</span>}>
                <p className="mb-4 text-[15px] text-muted">
                  {selected.versions.length === 0
                    ? "No version has been saved yet, so the built-in default text is in use. Saving creates version 1."
                    : `The engine currently uses ${selected.effective.builtin ? "the built-in default text (every saved version is deactivated)" : `version ${selected.effective.version}`}.`}
                  {" "}Kind: <strong>{selected.kind}</strong>.
                </p>
                <TemplateEditor
                  key={`${selected.key}:${selected.channel}:${selected.versions[0]?.version ?? 0}`}
                  templateKey={selected.key} channel={selected.channel === "sms" ? "sms" : "email"}
                  initialSubject={selected.effective.subject ?? ""} initialBody={selected.effective.body}
                  latestVersion={selected.versions[0]?.version ?? 0}
                  suppliedVariables={supplied} otherVariables={other}
                />
              </Card>

              <Card title="Version history" padded={false}>
                {selected.versions.length === 0 ? (
                  <div className="p-5"><EmptyState title="No saved versions">Only the built-in default exists.</EmptyState></div>
                ) : (
                  <ScrollRegion className={tableClass.wrap + " border-0"}>
                    <table className={tableClass.table}>
                      <caption className="sr-only">Saved versions of this template</caption>
                      <thead><tr>{["Version", "Saved", "Status", "Text", ""].map((h, i) => <th key={`${h}${i}`} scope="col" className={tableClass.th}>{h || <span className="sr-only">Action</span>}</th>)}</tr></thead>
                      <tbody>
                        {selected.versions.map((v) => (
                          <tr key={v.id}>
                            <td className={tableClass.td + " font-bold tabular-nums"}>v{v.version}</td>
                            <td className={tableClass.td}>{v.createdAt ? formatLocal(v.createdAt, tz) : "–"}</td>
                            <td className={tableClass.td}>
                              {v.isActive ? (selected.effective.id === v.id ? <Badge tone="good">In use</Badge> : <Badge tone="neutral">Active (older)</Badge>) : <Badge tone="warn">Deactivated</Badge>}
                            </td>
                            <td className={tableClass.td}>
                              <details>
                                <summary className="min-h-11 cursor-pointer py-2 font-semibold text-brand">Show text</summary>
                                {v.subject && <p className="mt-1 text-sm"><span className="font-semibold">Subject:</span> {v.subject}</p>}
                                <pre className="mt-1 max-w-xl whitespace-pre-wrap break-words rounded-xl bg-[#f0eee6] p-3 font-sans text-sm">{v.body}</pre>
                              </details>
                            </td>
                            <td className={tableClass.td}>
                              {v.id && <ActionButton action={setTemplateActiveAction.bind(null, v.id, !v.isActive)} variant="secondary" pendingLabel="Saving…"
                                confirm={v.isActive ? "Deactivate this version? The engine will use the newest remaining active version, or the built-in default if none is left." : undefined}>
                                {v.isActive ? "Deactivate" : "Activate"}
                              </ActionButton>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                )}
              </Card>
            </section>
          )}
        </div>
      </FlashProvider>
    </>
  );
}
