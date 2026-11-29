"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createServerClient } from "@supabase/ssr";
import { z } from "zod";
import { getAuthMode, getEnv } from "@/config/env";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { headers } from "next/headers";
import { DEMO_COOKIE, DEMO_SESSION_TTL, MEMBER_COOKIE, issueDemoSessionToken, sessionCookieOptions } from "./session";

/** Demo sign-in: pick one of the seeded demo staff accounts. Exists ONLY in demo auth mode. */
export async function demoSignIn(formData: FormData) {
  if (getAuthMode() !== "demo") throw new Error("Demo sign-in is not available");
  const userId = z.string().uuid().parse(formData.get("userId"));
  const db = await getDb();
  // Only seeded demo accounts can be assumed, never a real staff user.
  const { rows } = await db.query("select 1 from staff_users where id = $1 and is_demo", [userId]);
  if (!rows[0]) throw new Error("Unknown demo account");
  (await cookies()).set(DEMO_COOKIE, issueDemoSessionToken(userId), sessionCookieOptions(DEMO_SESSION_TTL));
  redirect("/dashboard");
}

const credentials = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) });

export interface SignInState { error?: string }

/** Supabase email/password sign-in (production). Rate limited per client address. */
export async function supabaseSignIn(_prev: SignInState, formData: FormData): Promise<SignInState> {
  if (getAuthMode() !== "supabase") return { error: "Sign-in is not configured." };
  const h = await headers();
  const ip = (h.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  if (!rateLimit(`login:${ip}`, 10, 15 * 60_000).allowed) return { error: "Too many attempts. Try again later." };
  const parsed = credentials.safeParse({ email: formData.get("email"), password: formData.get("password") });
  if (!parsed.success) return { error: "Enter a valid email and password." };

  const jar = await cookies();
  const env = getEnv();
  const supabase = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: { getAll: () => jar.getAll(), setAll: (list) => list.forEach(({ name, value, options }) => jar.set(name, value, options)) },
  });
  const { error } = await supabase.auth.signInWithPassword(parsed.data);
  // One generic message: never reveal whether the account exists.
  if (error) return { error: "Incorrect email or password." };
  redirect("/dashboard");
}

export async function signOut() {
  const jar = await cookies();
  jar.delete(DEMO_COOKIE);
  jar.delete(MEMBER_COOKIE);
  if (getAuthMode() === "supabase") {
    const env = getEnv();
    const supabase = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
      cookies: { getAll: () => jar.getAll(), setAll: (list) => list.forEach(({ name, value, options }) => jar.set(name, value, options)) },
    });
    await supabase.auth.signOut();
  }
  redirect("/login");
}
