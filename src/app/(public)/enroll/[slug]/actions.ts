"use server";

import { headers } from "next/headers";
import { getEnv, isDemoData } from "@/config/env";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { issueMemberLinkToken } from "@/lib/auth/session";
import { enrollByIdentity } from "@/modules/loyalty/portal";
import type { EnrollFormState } from "@/components/member/enroll-form";

/** Every response takes at least this long, so timing does not reveal whether a record matched. */
const MIN_RESPONSE_MS = 700;

const text = (v: FormDataEntryValue | null, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

/**
 * Public secure-link request. Unauthenticated by design, so: input is Zod-parsed inside
 * enrollByIdentity, it is rate limited per client and per email, and the reply is the same generic
 * message whether or not a record matched. The link origin comes from configuration, never from the
 * request Host header (which an attacker controls).
 */
export async function requestSecureLink(_prev: EnrollFormState, formData: FormData): Promise<EnrollFormState> {
  const started = Date.now();
  const env = getEnv();
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "unknown").split(",")[0].trim();
  const email = text(formData.get("email"), 320);

  await ensureDemoReady();
  const result = await enrollByIdentity(await getDb(), {
    slug: text(formData.get("slug"), 80), email, phoneLast4: text(formData.get("phoneLast4"), 16),
    acceptedTerms: formData.get("terms") === "on", ip,
    issueLink: issueMemberLinkToken,
    appUrl: env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000",
    exposeDemoLink: isDemoData(),
    liveMessagingEnabled: env.MESSAGING_ENABLED,
  });

  const wait = MIN_RESPONSE_MS - (Date.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));

  switch (result.status) {
    case "invalid": return { status: "invalid", errors: result.errors, values: { email } };
    case "rate_limited": return { status: "rate_limited", retryAfterSeconds: result.retryAfterSeconds, values: { email } };
    default: return { status: "accepted", message: result.message, demoLink: result.demoLink };
  }
}
