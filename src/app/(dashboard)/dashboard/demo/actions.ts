"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/lib/database";
import { isDemoData } from "@/config/env";
import { assertStaff } from "@/lib/auth/session";
import { runSchedulerNow, simulateAttendance, simulateBooking, simulateClassHeld, simulateLateCancellation } from "@/modules/demo/tools";

async function guard() {
  const s = await assertStaff("settings.manage");
  if (!isDemoData()) throw new Error("Demonstration tools are disabled outside demonstration data");
  return s;
}
const done = (msg: string): never => {
  revalidatePath("/dashboard", "layout");
  redirect(`/dashboard/demo?msg=${encodeURIComponent(msg)}`);
};
const uuid = z.string().uuid();
const pair = z.string().regex(/^[0-9a-f-]{36}\|[0-9a-f-]{36}$/i).transform((v) => { const [memberId, classId] = v.split("|"); return { memberId: uuid.parse(memberId), classId: uuid.parse(classId) }; });

export async function attendAction(formData: FormData) {
  const s = await guard();
  const memberId = uuid.parse(formData.get("memberId"));
  const count = z.coerce.number().int().min(1).max(15).parse(formData.get("count"));
  const db = await getDb();
  await simulateAttendance(db, { organizationId: s.orgId, memberId, count });
  const r = await runSchedulerNow(db, s.orgId);
  done(`Simulated ${count} verified attendance(s) and ran the scheduler (${r.succeeded} job(s) succeeded).`);
}

export async function bookAction(formData: FormData) {
  const s = await guard();
  const db = await getDb();
  const p = pair.parse(formData.get("pair"));
  await simulateBooking(db, { organizationId: s.orgId, memberId: p.memberId, classId: p.classId });
  const r = await runSchedulerNow(db, s.orgId);
  done(`Simulated a booking and ran the scheduler (${r.succeeded} job(s) succeeded).`);
}

export async function heldAction(formData: FormData) {
  const s = await guard();
  const db = await getDb();
  const p = pair.parse(formData.get("pair"));
  await simulateClassHeld(db, { organizationId: s.orgId, memberId: p.memberId, classId: p.classId });
  const r = await runSchedulerNow(db, s.orgId);
  done(`Simulated the class being held with a verified check-in and ran the scheduler (${r.succeeded} job(s) succeeded).`);
}

export async function lateCancelAction(formData: FormData) {
  const s = await guard();
  const db = await getDb();
  await simulateLateCancellation(db, { organizationId: s.orgId, classId: uuid.parse(formData.get("classId")) });
  const r = await runSchedulerNow(db, s.orgId);
  done(`Simulated a late cancellation and ran the scheduler (${r.succeeded} job(s) succeeded). A freed-spot offer appears under Campaigns if anyone could be invited.`);
}

export async function schedulerAction() {
  const s = await guard();
  const r = await runSchedulerNow(await getDb(), s.orgId);
  done(`Scheduler ran ${r.ran} job(s): ${r.succeeded} succeeded, ${r.retried} will retry, ${r.dead} dead.`);
}
