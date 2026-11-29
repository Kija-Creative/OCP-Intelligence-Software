"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { rateLimit } from "@/lib/security/rate-limit";
import { unsubscribeWithToken } from "@/modules/notifications/consent";

const SAFE_TOKEN = /^[A-Za-z0-9_.-]{10,2048}$/;

/**
 * The ONLY place an unsubscribe happens: a POST from the confirmation button. A GET never changes anything,
 * because mail scanners and link previewers fetch URLs automatically. Public endpoint, so it is rate limited
 * per client address and runs as the system actor with explicit organization filters (inside the consent module).
 */
export async function confirmUnsubscribeAction(token: string): Promise<void> {
  if (!SAFE_TOKEN.test(token)) redirect("/u/invalid");
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "unknown").split(",")[0].trim().slice(0, 64);
  if (!rateLimit(`unsubscribe:${ip}`, 20, 15 * 60_000).allowed) redirect(`/u/${token}?e=rate`);

  await ensureDemoReady();
  const db = await getDb();
  const out = await unsubscribeWithToken(db, token);
  if (out.status === "invalid_token") redirect(`/u/${token}`); // the page explains expired / invalid links
  if (out.status === "member_not_found") redirect(`/u/${token}`);
  redirect(`/u/${token}?done=1`);
}
