import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/database";
import { rateLimit } from "@/lib/security/rate-limit";
import { appleWebService } from "@/modules/wallet/apple-config";
import { registerDevice, unregisterDevice } from "@/modules/wallet/service";

type Ctx = { params: Promise<{ device: string; passTypeId: string; serial: string }> };
const reply = (r: { status: number }) => new NextResponse(null, { status: r.status });
const guard = (req: NextRequest) => {
  const ip = (req.headers.get("x-forwarded-for") ?? "unknown").split(",")[0].trim();
  return rateLimit(`wallet-ws:${ip}`, 300, 60_000).allowed;
};

/** PassKit web service: register a device for push updates. */
export async function POST(req: NextRequest, { params }: Ctx) {
  const ws = appleWebService();
  if (!ws) return NextResponse.json({ error: "wallet_not_configured" }, { status: 503 });
  if (!guard(req)) return new NextResponse(null, { status: 429 });
  const { device, passTypeId, serial } = await params;
  const body = (await req.json().catch(() => ({}))) as { pushToken?: unknown };
  return reply(await registerDevice(await getDb(), { deviceId: device, passTypeId, expectedPassTypeId: ws.passTypeId, serial, authHeader: req.headers.get("authorization"), pushToken: body.pushToken }));
}

/** PassKit web service: unregister a device. */
export async function DELETE(req: NextRequest, { params }: Ctx) {
  const ws = appleWebService();
  if (!ws) return NextResponse.json({ error: "wallet_not_configured" }, { status: 503 });
  if (!guard(req)) return new NextResponse(null, { status: 429 });
  const { device, passTypeId, serial } = await params;
  return reply(await unregisterDevice(await getDb(), { deviceId: device, passTypeId, expectedPassTypeId: ws.passTypeId, serial, authHeader: req.headers.get("authorization") }));
}
