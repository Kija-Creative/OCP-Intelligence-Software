"use server";

import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import { z } from "zod";
import { assertStaff } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { withActor } from "@/lib/database/actor";
import { runAction } from "@/components/campaigns/run-action";
import type { ActionState, TemplatePreviewResult } from "@/components/campaigns/action-types";
import { checkTemplate, createTemplateVersion, loadFooterInputs, renderPreview, setTemplateActive } from "@/modules/settings/templates";

export async function createTemplateVersionAction(values: unknown): Promise<ActionState> {
  const r = await runAction("settings.manage", async (c) => {
    const out = await createTemplateVersion(c.db, c.settings, values);
    return {
      message: `Saved as version ${out.version}. It is now the version the engine uses; earlier versions are kept.`,
      details: out.warnings,
    };
  });
  revalidatePath("/dashboard/templates");
  return r;
}

export async function setTemplateActiveAction(id: string, active: boolean): Promise<ActionState> {
  const r = await runAction("settings.manage", async (c) => {
    const out = await setTemplateActive(c.db, c.settings, { id: z.string().uuid().parse(id), active: z.boolean().parse(active) });
    return {
      message: !out.changed ? "Nothing changed." : active ? "Version activated." : "Version deactivated.",
      details: out.changed && !active ? ["The engine now uses the newest remaining active version. If none remain, it falls back to the built-in default text."] : undefined,
    };
  });
  revalidatePath("/dashboard/templates");
  return r;
}

const previewInput = z.object({ channel: z.enum(["email", "sms"]), subject: z.string().max(400).optional(), body: z.string().max(5000) });

/** Renders the draft with SAMPLE values and the organization's real compliance footer. Nothing is stored or sent. */
export async function previewTemplateAction(values: unknown): Promise<TemplatePreviewResult> {
  try {
    const s = await assertStaff("settings.manage");
    const input = previewInput.safeParse(values);
    if (!input.success) return { ok: false, errors: ["The draft is too long to preview."], warnings: [] };
    const { channel, subject, body } = input.data;
    const check = checkTemplate({ channel, subject, body });
    if (!check.ok) return { ok: false, errors: check.errors, warnings: [] };
    const db = await getDb();
    const footer = await withActor(db, { kind: "staff", userId: s.userId }, (tx) => loadFooterInputs(tx, s.orgId));
    const p = renderPreview(channel, { subject: channel === "email" ? subject : null, body }, footer);
    return { ok: p.ok, errors: p.problems, warnings: check.warnings, subject: p.subject, body: p.body, characters: p.characters, smsSegments: p.smsSegments };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, errors: ["Preview is unavailable (you may have been signed out)."], warnings: [] };
  }
}
