import { NextResponse } from "next/server";
import { getDb } from "@/lib/database";
import { getAuthMode, getEnv, isDemoData } from "@/config/env";

/** Liveness + database connectivity. Reveals only coarse mode flags, never configuration values. */
export async function GET() {
  try {
    const db = await getDb();
    await db.query("select 1");
    const env = getEnv();
    return NextResponse.json({
      status: "ok",
      database: db.driver,
      mode: { auth: getAuthMode(), data: isDemoData() ? "demo" : "live", arketa: env.ARKETA_MODE, messaging: env.MESSAGING_ENABLED ? "enabled" : "disabled" },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ status: "error" }, { status: 503 });
  }
}
