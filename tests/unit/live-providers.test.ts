import { describe, expect, it } from "vitest";
import {
  ResendEmailProvider, TwilioSmsProvider, signSvix, signTwilio, verifySvixSignature, verifyTwilioSignature,
} from "@/modules/notifications/live-providers";
import { ProviderError } from "@/modules/notifications/providers";
import { classifyInboundSms } from "@/modules/notifications/inbound";

const msg = { channel: "email" as const, to: "ava@example.test", subject: "Hi", body: "Hello", idempotencyKey: "k-1", unsubscribeUrl: "https://app.test/u/tok" };
type Captured = { url: string; init: RequestInit };
const fetchReturning = (status: number, body: unknown) => {
  const captured: Captured[] = [];
  const impl = (async (url: string, init: RequestInit) => { captured.push({ url, init }); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
  return { impl, captured };
};

describe("Resend email adapter (shape-tested double: not run against the real service)", () => {
  it("posts to the Resend API with bearer auth, idempotency key and an unsubscribe header", async () => {
    const f = fetchReturning(200, { id: "re_123" });
    const out = await new ResendEmailProvider({ apiKey: "re_key", from: "OCP <hello@mail.example.test>", fetchImpl: f.impl }).send(msg);
    expect(out).toEqual({ providerMessageId: "re_123" });
    const h = f.captured[0].init.headers as Record<string, string>;
    expect(f.captured[0].url).toBe("https://api.resend.com/emails");
    expect(h.Authorization).toBe("Bearer re_key");
    expect(h["Idempotency-Key"]).toBe("k-1");
    const body = JSON.parse(f.captured[0].init.body as string);
    expect(body).toMatchObject({ to: ["ava@example.test"], subject: "Hi", text: "Hello", headers: { "List-Unsubscribe": "<https://app.test/u/tok>" } });
  });
  it("classifies failures: 429/5xx retryable, other 4xx permanent, never leaking the key", async () => {
    for (const [status, retry] of [[429, true], [500, true], [503, true], [422, false], [403, false]] as const) {
      const f = fetchReturning(status, { message: "x" });
      const err = await new ResendEmailProvider({ apiKey: "re_secret_key", from: "a@b.test", fetchImpl: f.impl }).send(msg).catch((e) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as ProviderError).retryable).toBe(retry);
      expect((err as Error).message).not.toContain("re_secret_key");
    }
  });
  it("treats a response without an id as a permanent failure and network errors as retryable", async () => {
    const noId = fetchReturning(200, {});
    expect((await new ResendEmailProvider({ apiKey: "k", from: "a@b.test", fetchImpl: noId.impl }).send(msg).catch((e) => e) as ProviderError).retryable).toBe(false);
    const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect((await new ResendEmailProvider({ apiKey: "k", from: "a@b.test", fetchImpl: down }).send(msg).catch((e) => e) as ProviderError).retryable).toBe(true);
  });
  it("refuses to construct without a key and verified sender", () => {
    expect(() => new ResendEmailProvider({ apiKey: "", from: "a@b.test" })).toThrow();
    expect(() => new ResendEmailProvider({ apiKey: "k", from: "" })).toThrow();
  });
});

describe("Twilio SMS adapter (shape-tested double: not run against the real service)", () => {
  const sid = `AC${"a".repeat(32)}`;
  const sms = { ...msg, channel: "sms" as const, to: "+12145550100", body: "Hi" };
  it("posts form-encoded to the Messages resource with Basic auth and the messaging service", async () => {
    const f = fetchReturning(201, { sid: "SM123" });
    const out = await new TwilioSmsProvider({ accountSid: sid, authToken: "tok", messagingServiceSid: "MG1", statusCallback: "https://app.test/api/webhooks/twilio/x", fetchImpl: f.impl }).send(sms);
    expect(out.providerMessageId).toBe("SM123");
    expect(f.captured[0].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`);
    const h = f.captured[0].init.headers as Record<string, string>;
    expect(h.Authorization).toBe(`Basic ${Buffer.from(`${sid}:tok`).toString("base64")}`);
    const form = new URLSearchParams(String(f.captured[0].init.body));
    expect(Object.fromEntries(form)).toMatchObject({ To: "+12145550100", MessagingServiceSid: "MG1", Body: "Hi", StatusCallback: "https://app.test/api/webhooks/twilio/x" });
  });
  it("a recipient who opted out (21610) is a permanent failure, 5xx/429 are retryable", async () => {
    const mk = (status: number, code?: number) => new TwilioSmsProvider({ accountSid: sid, authToken: "tok", messagingServiceSid: "MG1", fetchImpl: fetchReturning(status, { code }).impl }).send(sms).then(
      () => { throw new Error("expected the send to fail"); }, (e: unknown) => e as ProviderError);
    const optOut = await mk(400, 21610);
    expect(optOut.retryable).toBe(false);
    expect(optOut.message).toMatch(/opted out/);
    expect((await mk(503)).retryable).toBe(true);
    expect((await mk(429)).retryable).toBe(true);
    expect((await mk(400, 21211)).retryable).toBe(false);
  });
  it("validates the account SID format", () => {
    expect(() => new TwilioSmsProvider({ accountSid: "nope", authToken: "t", messagingServiceSid: "MG" })).toThrow(/SID/);
  });
});

describe("webhook signatures", () => {
  const secret = `whsec_${Buffer.from("super-secret-signing-key").toString("base64")}`;
  const body = JSON.stringify({ type: "email.delivered", data: { email_id: "re_1" } });
  const now = new Date("2026-03-11T16:00:00Z");
  const ts = String(Math.floor(now.getTime() / 1000));
  const base = { secret, id: "msg_1", timestamp: ts, rawBody: body, now };

  it("accepts a correctly signed Svix request (also when several signatures are listed)", () => {
    const sig = signSvix(secret, "msg_1", ts, body);
    expect(verifySvixSignature({ ...base, signatureHeader: sig })).toBe(true);
    expect(verifySvixSignature({ ...base, signatureHeader: `v1,AAAA ${sig}` })).toBe(true);
  });
  it("rejects tampered bodies, wrong secrets, missing headers and unknown versions", () => {
    const sig = signSvix(secret, "msg_1", ts, body);
    expect(verifySvixSignature({ ...base, rawBody: body + " ", signatureHeader: sig })).toBe(false);
    expect(verifySvixSignature({ ...base, secret: "whsec_" + Buffer.from("other").toString("base64"), signatureHeader: sig })).toBe(false);
    expect(verifySvixSignature({ ...base, signatureHeader: null })).toBe(false);
    expect(verifySvixSignature({ ...base, id: null, signatureHeader: sig })).toBe(false);
    expect(verifySvixSignature({ ...base, signatureHeader: sig.replace("v1,", "v2,") })).toBe(false);
    expect(verifySvixSignature({ ...base, secret: "", signatureHeader: sig })).toBe(false);
  });
  it("rejects replays outside the tolerance window", () => {
    const old = String(Math.floor(now.getTime() / 1000) - 3600);
    expect(verifySvixSignature({ ...base, timestamp: old, signatureHeader: signSvix(secret, "msg_1", old, body) })).toBe(false);
    const future = String(Math.floor(now.getTime() / 1000) + 3600);
    expect(verifySvixSignature({ ...base, timestamp: future, signatureHeader: signSvix(secret, "msg_1", future, body) })).toBe(false);
  });

  const url = "https://app.example.test/api/webhooks/twilio/ocp";
  const params = { From: "+12145550100", Body: "STOP", MessageSid: "SM1" };
  it("accepts a correctly signed Twilio request and ignores parameter order", () => {
    const sig = signTwilio("auth-token", url, params);
    expect(verifyTwilioSignature({ authToken: "auth-token", url, params, signature: sig })).toBe(true);
    expect(verifyTwilioSignature({ authToken: "auth-token", url, params: { MessageSid: "SM1", Body: "STOP", From: "+12145550100" }, signature: sig })).toBe(true);
  });
  it("rejects changed parameters, a different URL, a wrong token or no signature", () => {
    const sig = signTwilio("auth-token", url, params);
    expect(verifyTwilioSignature({ authToken: "auth-token", url, params: { ...params, Body: "START" }, signature: sig })).toBe(false);
    expect(verifyTwilioSignature({ authToken: "auth-token", url: url + "?x=1", params, signature: sig })).toBe(false);
    expect(verifyTwilioSignature({ authToken: "wrong", url, params, signature: sig })).toBe(false);
    expect(verifyTwilioSignature({ authToken: "auth-token", url, params, signature: null })).toBe(false);
    expect(verifyTwilioSignature({ authToken: "", url, params, signature: sig })).toBe(false);
  });
});

describe("inbound SMS keywords", () => {
  it.each([["STOP", "stop"], ["stop", "stop"], [" Stop. ", "stop"], ["UNSUBSCRIBE", "stop"], ["cancel", "stop"], ["QUIT", "stop"], ["END", "stop"], ["STOPALL", "stop"],
    ["START", "start"], ["yes", "start"], ["HELP", "help"], ["info", "help"]] as const)("%s -> %s", (input, out) => expect(classifyInboundSms(input)).toBe(out));
  it("does not treat ordinary sentences containing a keyword as a command", () => {
    for (const t of ["please stop calling me", "I can't stop smiling", "yes please book me in", "hello", ""]) expect(classifyInboundSms(t)).toBeNull();
  });
});
