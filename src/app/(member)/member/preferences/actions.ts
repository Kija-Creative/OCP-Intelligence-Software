"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireMember } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { setPreferredStudio, updateConsent } from "@/modules/loyalty/portal";

const BASE = "/member/preferences";

const consentSchema = z.object({ channel: z.enum(["email", "sms"]), status: z.enum(["opted_in", "opted_out"]) });
const studioSchema = z.object({ locationId: z.union([z.uuid(), z.literal("")]) });

/** Explicit promotional opt-in / opt-out for one channel, recorded with the wording version shown. */
export async function saveConsent(formData: FormData) {
  const session = await requireMember(); // members only: the session decides WHOSE preferences change, never the form
  if (!rateLimit(`prefs:${session.memberId}`, 30, 10 * 60_000).allowed) redirect(`${BASE}?error=rate`);
  const parsed = consentSchema.safeParse({ channel: formData.get("channel"), status: formData.get("status") });
  if (!parsed.success) redirect(`${BASE}?error=invalid`);
  const res = await updateConsent(await getDb(), { organizationId: session.orgId, memberId: session.memberId, ...parsed.data });
  revalidatePath(BASE);
  redirect(res.ok ? `${BASE}?saved=${parsed.data.channel}-${parsed.data.status}${res.blockedByHardSuppression ? "&blocked=1" : ""}` : `${BASE}?error=${res.error}`);
}

/** Sets (or clears) the preferred studio through a narrowly scoped trusted update (members have no UPDATE grant). */
export async function saveStudio(formData: FormData) {
  const session = await requireMember();
  if (!rateLimit(`prefs:${session.memberId}`, 30, 10 * 60_000).allowed) redirect(`${BASE}?error=rate`);
  const parsed = studioSchema.safeParse({ locationId: formData.get("locationId") ?? "" });
  if (!parsed.success) redirect(`${BASE}?error=invalid`);
  const res = await setPreferredStudio(await getDb(), { organizationId: session.orgId, memberId: session.memberId, locationId: parsed.data.locationId || null });
  revalidatePath(BASE);
  revalidatePath("/member");
  redirect(res.ok ? `${BASE}?saved=studio` : `${BASE}?error=studio`);
}
