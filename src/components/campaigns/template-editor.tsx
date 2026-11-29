"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { buttonClass, Field, inputClass, Notice } from "@/components/shared/ui";
import { createTemplateVersionAction, previewTemplateAction } from "@/app/(dashboard)/dashboard/templates/actions";
import type { ActionState, TemplatePreviewResult } from "./action-types";
import { ResultNotice } from "./flash";

interface Props {
  templateKey: string;
  channel: "email" | "sms";
  initialSubject: string;
  initialBody: string;
  /** Latest stored version, or 0 when only the built-in default exists. */
  latestVersion: number;
  suppliedVariables: string[];
  otherVariables: string[];
}

/** Editor that saves a NEW VERSION (never edits in place) and previews it server-side with SAMPLE values. */
export function TemplateEditor({ templateKey, channel, initialSubject, initialBody, latestVersion, suppliedVariables, otherVariables }: Props) {
  const [subject, setSubject] = useState(initialSubject);
  const [body, setBody] = useState(initialBody);
  const [preview, setPreview] = useState<{ key: string; result: TemplatePreviewResult } | null>(null);
  const [saved, setSaved] = useState<ActionState | null>(null);
  const [pending, start] = useTransition();
  const area = useRef<HTMLTextAreaElement>(null);
  const draftKey = `${channel}\u0000${subject}\u0000${body}`;

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      previewTemplateAction({ channel, subject: channel === "email" ? subject : undefined, body }).then((result) => {
        if (!cancelled) setPreview({ key: draftKey, result });
      });
    }, 450);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [channel, subject, body, draftKey]);

  const insert = (name: string) => {
    const el = area.current;
    const token = `{{${name}}}`;
    if (!el) { setBody((b) => `${b}${token}`); return; }
    const from = el.selectionStart ?? body.length;
    const to = el.selectionEnd ?? from;
    setBody(`${body.slice(0, from)}${token}${body.slice(to)}`);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(from + token.length, from + token.length); });
  };

  const fresh = preview && preview.key === draftKey ? preview.result : null;
  const shown = preview?.result;
  const unchanged = body.trim() === initialBody.trim() && (channel === "sms" || subject.trim() === initialSubject.trim());
  const blocked = Boolean(fresh && !fresh.ok && fresh.errors.length > 0);

  return (
    <form
      className="space-y-4"
      aria-label={`Edit ${templateKey} ${channel} template`}
      onSubmit={(e) => {
        e.preventDefault();
        setSaved(null);
        start(async () => setSaved(await createTemplateVersionAction({ key: templateKey, channel, subject: channel === "email" ? subject : undefined, body })));
      }}
    >
      {channel === "email" && (
        <Field label="Subject" htmlFor="tpl-subject">
          <input id="tpl-subject" className={inputClass} value={subject} onChange={(e) => setSubject(e.target.value)} maxLength={200} autoComplete="off" />
        </Field>
      )}
      <Field label="Message" htmlFor="tpl-body" hint={`${body.length} characters${channel === "sms" ? " (limit 480 before the compliance footer)" : ""}. Write {{variable}} where a value belongs; no per-message AI is used.`}>
        <textarea id="tpl-body" ref={area} className={`${inputClass} min-h-40 font-sans`} rows={7} value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} />
      </Field>

      <div>
        <p className="text-sm font-semibold">Insert a variable</p>
        <div className="mt-1 flex flex-wrap gap-2">
          {suppliedVariables.map((v) => <button key={v} type="button" onClick={() => insert(v)} className="min-h-11 rounded-xl border border-line bg-card px-3 font-mono text-sm hover:bg-[#efece4]">{`{{${v}}}`}</button>)}
        </div>
        {otherVariables.length > 0 && <p className="mt-2 text-sm text-muted">Not available in campaign messages yet (a message using them would be suppressed): {otherVariables.map((v) => `{{${v}}}`).join(" ")}</p>}
      </div>

      <section aria-label="Preview" aria-live="polite" className="rounded-xl border border-line bg-[#f7f5ef] p-4">
        <p className="mb-2 flex flex-wrap items-center gap-2 font-bold">Preview <span className="rounded-full bg-[#fbe8c8] px-2.5 py-0.5 text-sm font-semibold text-[#6b3d03]">SAMPLE values</span>
          {!fresh && <span className="text-sm font-normal text-muted">updating…</span>}</p>
        {!shown ? <p className="text-muted">Rendering…</p> : (
          <div className={fresh ? undefined : "opacity-60"}>
            {shown.errors.length > 0 && <Notice tone="bad" title={shown.ok ? "Problem" : "This version cannot be saved yet"}><ul className="list-disc pl-5">{shown.errors.map((er) => <li key={er}>{er}</li>)}</ul></Notice>}
            {shown.warnings.length > 0 && <div className="mt-2"><Notice tone="warn" title="Worth a look"><ul className="list-disc pl-5">{shown.warnings.map((w) => <li key={w}>{w}</li>)}</ul></Notice></div>}
            {shown.body !== undefined && (
              <div className="mt-2">
                {shown.subject && <p className="mb-1"><span className="text-sm font-semibold uppercase text-muted">Subject</span><br />{shown.subject}</p>}
                <pre className="whitespace-pre-wrap break-words rounded-xl bg-white p-3 font-sans text-[15px]">{shown.body}</pre>
                <p className="mt-1 text-sm text-muted">{shown.characters} characters including the footer{shown.smsSegments ? ` · about ${shown.smsSegments} SMS segment(s)` : ""}. The footer and unsubscribe/STOP wording are added automatically to every promotional message.</p>
              </div>
            )}
          </div>
        )}
      </section>

      {saved && <ResultNotice result={saved} />}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className={buttonClass.primary} disabled={pending || blocked || unchanged} aria-disabled={pending || blocked || unchanged}>
          {pending ? "Saving…" : `Save as version ${latestVersion + 1}`}
        </button>
        <p className="text-sm text-muted">{unchanged ? "Change the text to save a new version." : "Saving never overwrites: earlier versions stay on record, and campaigns use the newest active version at their next send."}</p>
      </div>
    </form>
  );
}
