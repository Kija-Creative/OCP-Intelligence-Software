import { describe, expect, it } from "vitest";
import { createLogger, redact, scrubString } from "@/lib/logging/logger";

describe("log redaction", () => {
  it("redacts credentials, tokens and personal contact details by key", () => {
    const out = redact({ apiKey: "k", Authorization: "Bearer abcdefghijklmnop", email: "a@b.test", phone: "+1214", first_name: "Ava", body: "Hi Ava", ok: 1 }) as Record<string, unknown>;
    expect(out).toEqual({ apiKey: "[redacted]", Authorization: "[redacted]", email: "[redacted]", phone: "[redacted]", first_name: "[redacted]", body: "[redacted]", ok: 1 });
  });
  it("redacts nested values and scrubs bearer tokens and long opaque strings from free text", () => {
    expect(scrubString("failed with Bearer abcdef1234567890xyz")).toBe("failed with Bearer [redacted]");
    expect(scrubString("key=" + "a".repeat(40))).toBe("key=[redacted-token]");
    expect((redact({ a: { password: "p" } }) as { a: { password: string } }).a.password).toBe("[redacted]");
  });
  it("keeps UUIDs so jobs and requests can be correlated", () => {
    const id = "0b9f3a52-6d1e-4c7a-9a55-2f3c8d7e1a10";
    expect(scrubString(`job ${id} failed`)).toBe(`job ${id} failed`);
  });
  it("emits one JSON line with level, message and redacted context", () => {
    const lines: string[] = [];
    const prev = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug"; // the test run defaults to "error" to keep output quiet
    try {
      createLogger({ app: "t" }, (l) => lines.push(l)).warn("hello", { token: "secret", n: 2 });
    } finally {
      if (prev === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = prev;
    }
    const j = JSON.parse(lines[0]);
    expect(j).toMatchObject({ level: "warn", msg: "hello", app: "t", token: "[redacted]", n: 2 });
  });
});
