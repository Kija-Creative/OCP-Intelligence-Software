import { describe, expect, it } from "vitest";
import { HttpClient, parseRetryAfter } from "@/modules/arketa/http";
import {
  AuthenticationError, ClientRequestError, InvalidResponseError, NetworkError, RateLimitedError, ServerError, UnsupportedCapabilityError, UnverifiedMappingError,
} from "@/modules/arketa/errors";
import { ARKETA_DEFAULT_BASE_URL, ArketaStudioProvider } from "@/modules/arketa/arketa-provider";
import { getPath, missingFields } from "@/modules/arketa/mapping";
import type { StudioMapping } from "@/modules/arketa/mapping";
import { parseCsv, CsvImportProvider } from "@/modules/arketa/csv";

type Reply = { status: number; body?: unknown; headers?: Record<string, string>; throws?: Error };
/** Scripted fetch: returns replies in order and records every request. */
function fakeFetch(replies: Reply[]) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const impl = (async (input: URL | string, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", headers: (init?.headers ?? {}) as Record<string, string> });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r.throws) throw r.throws;
    return new Response(r.body === undefined ? "{}" : typeof r.body === "string" ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const noSleep = () => { const slept: number[] = []; return { sleep: async (ms: number) => { slept.push(ms); }, slept }; };
const client = (replies: Reply[], extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) => {
  const f = fakeFetch(replies);
  const s = noSleep();
  return { http: new HttpClient({ baseUrl: "https://api.example.test/v0", headers: { Authorization: "Bearer SECRET-KEY-123" }, fetchImpl: f.impl, sleep: s.sleep, random: () => 1, requestsPerSecond: 1000, ...extra }), ...f, ...s };
};

describe("HTTP client", () => {
  it("sends GET with the bearer header and parses JSON", async () => {
    const c = client([{ status: 200, body: { ok: true } }]);
    const r = await c.http.get("p1/classes", { limit: 10 });
    expect(r.json).toEqual({ ok: true });
    expect(c.calls[0]).toMatchObject({ method: "GET", url: "https://api.example.test/v0/p1/classes?limit=10" });
    expect(c.calls[0].headers.Authorization).toBe("Bearer SECRET-KEY-123");
  });

  it("retries HTTP 429, honouring Retry-After as a floor, then succeeds", async () => {
    const c = client([{ status: 429, headers: { "retry-after": "3" } }, { status: 429, headers: { "retry-after": "1" } }, { status: 200, body: [] }]);
    const r = await c.http.get("x");
    expect(r.attempts).toBe(3);
    expect(c.slept.filter((ms) => ms >= 1000).length).toBeGreaterThanOrEqual(2);
    expect(c.slept[0]).toBeGreaterThanOrEqual(3000);
  });

  it("gives up after the retry limit on persistent 429 with a typed error", async () => {
    const c = client([{ status: 429 }], { maxRetries: 2 });
    await expect(c.http.get("x")).rejects.toBeInstanceOf(RateLimitedError);
    expect(c.calls).toHaveLength(3);
  });

  it("retries temporary 5xx and network failures with exponential backoff and jitter", async () => {
    const c = client([{ status: 503 }, { status: 502 }, { status: 200, body: { ok: 1 } }], { baseBackoffMs: 100 });
    await c.http.get("x");
    const backoffs = c.slept.filter((ms) => ms >= 25); // ignore the tiny rate-limiter spacing sleeps
    expect(backoffs).toHaveLength(2);
    expect(backoffs[1]).toBeGreaterThan(backoffs[0]);
    const n = client([{ status: 200, throws: new TypeError("fetch failed") }, { status: 200, body: {} }]);
    expect((await n.http.get("x")).attempts).toBe(2);
    const dead = client([{ status: 200, throws: new TypeError("fetch failed") }], { maxRetries: 1 });
    await expect(dead.http.get("x")).rejects.toBeInstanceOf(NetworkError);
  });

  it("never retries authentication failures (could lock the key out)", async () => {
    for (const status of [401, 403]) {
      const c = client([{ status }]);
      await expect(c.http.get("x")).rejects.toBeInstanceOf(AuthenticationError);
      expect(c.calls).toHaveLength(1);
    }
  });

  it("does not retry other client errors and surfaces invalid JSON clearly", async () => {
    const c = client([{ status: 404 }]);
    await expect(c.http.get("x")).rejects.toBeInstanceOf(ClientRequestError);
    expect(c.calls).toHaveLength(1);
    const bad = client([{ status: 200, body: "<html>not json</html>" }]);
    await expect(bad.http.get("x")).rejects.toBeInstanceOf(InvalidResponseError);
  });

  it("exhausted 5xx raises a typed server error", async () => {
    await expect(client([{ status: 500 }], { maxRetries: 1 }).http.get("x")).rejects.toBeInstanceOf(ServerError);
  });

  it("never leaks the API key into error messages", async () => {
    const msgs: string[] = [];
    for (const r of [{ status: 401 }, { status: 404 }, { status: 500 }, { status: 429 }] as Reply[]) {
      try { await client([r], { maxRetries: 0 }).http.get("x"); } catch (e) { msgs.push((e as Error).message); }
    }
    expect(msgs.length).toBe(4);
    expect(msgs.join(" ")).not.toContain("SECRET-KEY-123");
  });

  it("only ever issues GET requests (read-only in the initial release)", async () => {
    const c = client([{ status: 200 }]);
    await c.http.get("x");
    expect(c.calls.every((x) => x.method === "GET")).toBe(true);
    expect((HttpClient.prototype as unknown as Record<string, unknown>).post).toBeUndefined();
  });

  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
  });
});

describe("Arketa provider: honest about what is verified", () => {
  const cfg = (over: Record<string, unknown> = {}, replies: Reply[] = [{ status: 200, body: [] }]) => {
    const f = fakeFetch(replies);
    return { provider: new ArketaStudioProvider({ partnerId: "partner_1", apiKey: "KEY", http: { fetchImpl: f.impl, sleep: async () => undefined, requestsPerSecond: 1000 }, ...over }), ...f };
  };

  it("targets the documented base URL, bearer auth and /{partnerId}/classes?limit=", async () => {
    const { provider, calls } = cfg({ mapping: classMapping }, [{ status: 200, body: { results: [] } }]);
    await provider.list("classes", { limit: 10 });
    expect(ARKETA_DEFAULT_BASE_URL).toBe("https://us-central1-sutra-prod.cloudfunctions.net/partnerApi/v0");
    expect(calls[0].url).toBe(`${ARKETA_DEFAULT_BASE_URL}/partner_1/classes?limit=10`);
    expect(calls[0].headers.Authorization).toBe("Bearer KEY");
  });

  it("refuses to sync classes until the field mapping is verified (never guesses field names)", async () => {
    const { provider, calls } = cfg();
    await expect(provider.list("classes", {})).rejects.toBeInstanceOf(UnverifiedMappingError);
    await expect(provider.list("classes", {})).rejects.toThrow(/startsAt/);
    expect(calls).toHaveLength(0); // no request is made with an unverified mapping
    expect(provider.capabilities().resources.classes.support).toBe("unverified");
  });

  it("does not fabricate endpoints: every other resource is unsupported until configured", async () => {
    const { provider } = cfg({ mapping: classMapping });
    for (const r of ["locations", "rooms", "reservations", "clients", "purchases", "memberships"] as const) {
      expect(provider.capabilities().resources[r].support).toBe("unsupported");
      await expect(provider.list(r, {})).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    }
    expect(provider.capabilities().attendance.support).toBe("unsupported");
    expect(provider.capabilities().referrals.support).toBe("unsupported");
  });

  it("maps a class when an administrator supplies the mapping (test-double shape, NOT Arketa's real schema)", async () => {
    const raw = [{ id: "c1", loc: "L1", start: "2026-03-12T14:00:00Z", end: "2026-03-12T14:50:00Z", cap: 10, state: "active", title: "Reformer", coach: "Sam" }];
    const { provider } = cfg({ mapping: classMapping }, [{ status: 200, body: { results: raw } }]);
    const page = await provider.list("classes", {});
    expect(page.items[0]).toMatchObject({ externalId: "c1", locationExternalId: "L1", capacity: 10, status: "scheduled", classTypeName: "Reformer", instructorName: "Sam", bookingUrl: null });
    expect(page.items[0].startsAt.toISOString()).toBe("2026-03-12T14:00:00.000Z");
  });

  it("reports invalid or unexpected response shapes", async () => {
    const wrong = cfg({ mapping: classMapping }, [{ status: 200, body: { nope: [] } }]);
    await expect(wrong.provider.list("classes", {})).rejects.toBeInstanceOf(InvalidResponseError);
    const allBad = cfg({ mapping: classMapping }, [{ status: 200, body: { results: [{ id: "x" }] } }]);
    await expect(allBad.provider.list("classes", {})).rejects.toThrow(/no usable records/);
  });

  it("keeps good records and reports rejected ones when only some are malformed", async () => {
    const good = { id: "c1", loc: "L1", start: "2026-03-12T14:00:00Z", end: "2026-03-12T14:50:00Z", cap: 10, state: "active" };
    const bad = { id: "c2", loc: "L1", start: "not a date", end: "2026-03-12T14:50:00Z", cap: 10, state: "active" };
    const { provider } = cfg({ mapping: classMapping }, [{ status: 200, body: { results: [good, bad] } }]);
    const page = await provider.list("classes", {});
    expect(page.items.map((i) => i.externalId)).toEqual(["c1"]);
    expect(page.rejected).toHaveLength(1);
  });

  it("handles missing optional fields and rejects unmapped status values", async () => {
    const minimal = { id: "c1", loc: "L1", start: "2026-03-12T14:00:00Z", end: "2026-03-12T14:50:00Z", cap: 8, state: "active" };
    const ok = await cfg({ mapping: classMapping }, [{ status: 200, body: { results: [minimal] } }]).provider.list("classes", {});
    expect(ok.items[0].instructorName).toBeUndefined();
    expect(ok.items[0].bookableCapacity).toBeUndefined();
    const weird = cfg({ mapping: classMapping }, [{ status: 200, body: { results: [{ ...minimal, state: "banana" }] } }]);
    await expect(weird.provider.list("classes", {})).rejects.toThrow(/no usable records/);
  });

  it("paginates only through explicitly configured cursor parameters", async () => {
    const mk = (id: string) => ({ id, loc: "L1", start: "2026-03-12T14:00:00Z", end: "2026-03-12T14:50:00Z", cap: 10, state: "active" });
    const { provider, calls } = cfg({ mapping: classMapping, pagination: { limitParam: "limit", defaultLimit: 2, cursorParam: "cursor", nextCursorPath: "meta.next" } },
      [{ status: 200, body: { results: [mk("a"), mk("b")], meta: { next: "tok2" } } }, { status: 200, body: { results: [mk("c")], meta: {} } }]);
    const p1 = await provider.list("classes", {});
    expect(p1.nextCursor).toBe("tok2");
    const p2 = await provider.list("classes", { cursor: p1.nextCursor });
    expect(p2.nextCursor).toBeNull();
    expect(calls[1].url).toContain("cursor=tok2");
  });

  it("requires a class id for per-class resources and substitutes it safely", async () => {
    const resMap: StudioMapping = { reservations: { itemsPath: "results", fields: { externalId: { path: "id" }, classExternalId: { path: "class" }, clientExternalId: { path: "client" }, status: { path: "s", transform: { type: "enum", values: { ok: "confirmed" } } }, bookedAt: { path: "at", transform: { type: "iso_date" } } } } };
    const { provider, calls } = cfg({ mapping: resMap, endpoints: { reservations: "classes/{classId}/reservations" }, perClass: { reservations: true } },
      [{ status: 200, body: { results: [{ id: "r1", class: "c1", client: "m1", s: "ok", at: "2026-03-01T10:00:00Z" }] } }]);
    expect(provider.capabilities().resources.reservations.scope).toBe("per_class");
    await expect(provider.list("reservations", {})).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await expect(provider.list("reservations", { classExternalId: "../../etc" })).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    await provider.list("reservations", { classExternalId: "c1" });
    expect(calls[0].url).toContain("/partner_1/classes/c1/reservations");
  });

  it("attendance is unverified unless explicitly mapped, and is never marked verified by default", async () => {
    const resMap: StudioMapping = { reservations: { itemsPath: "results", fields: {
      externalId: { path: "id" }, classExternalId: { path: "class" }, clientExternalId: { path: "client" }, bookedAt: { path: "at", transform: { type: "iso_date" } },
      status: { path: "s", transform: { type: "enum", values: { ok: "confirmed" } } },
      attendanceStatus: { path: "checkin", transform: { type: "enum", values: { yes: "checked_in", no: "no_show" } } },
    } } };
    const { provider } = cfg({ mapping: resMap, endpoints: { reservations: "res" } }, [{ status: 200, body: { results: [{ id: "r", class: "c", client: "m", s: "ok", at: "2026-03-01T10:00:00Z", checkin: "yes" }] } }]);
    expect(provider.capabilities().attendance.support).toBe("unverified");
    const page = await provider.list("reservations", {});
    expect(page.items[0].attendance).toMatchObject({ status: "checked_in", verified: false }); // admin must set attendanceVerified explicitly
  });

  it("probe() reveals key NAMES only, never values (no member data exposed)", async () => {
    const { provider } = cfg({}, [{ status: 200, body: { data: [{ id: "c1", capacity: 10, instructorEmail: "private@example.test" }], total: 1 } }]);
    const p = await provider.probe();
    expect(p).toMatchObject({ topLevelKeys: ["data", "total"], arrayPaths: ["data"], itemKeys: ["id", "capacity", "instructorEmail"] });
    expect(JSON.stringify(p)).not.toContain("private@example.test");
  });

  it("validates configuration: partner id, endpoints, https base URL, key", () => {
    expect(() => new ArketaStudioProvider({ partnerId: "bad id!", apiKey: "k" })).toThrow(/partner/i);
    expect(() => new ArketaStudioProvider({ partnerId: "p", apiKey: "" })).toThrow(/key/i);
    expect(() => new ArketaStudioProvider({ partnerId: "p", apiKey: "k", baseUrl: "http://insecure.test" })).toThrow(/https/);
    expect(() => new ArketaStudioProvider({ partnerId: "p", apiKey: "k", endpoints: { classes: "../x?y=1" } })).toThrow(/endpoint/i);
  });

  it("is a live (not mock) provider and labels itself accordingly", () => {
    const { provider } = cfg();
    expect(provider).toMatchObject({ mode: "live", source: "arketa" });
  });
});

const classMapping: StudioMapping = {
  classes: {
    itemsPath: "results",
    fields: {
      externalId: { path: "id" }, locationExternalId: { path: "loc" }, startsAt: { path: "start", transform: { type: "iso_date" } },
      endsAt: { path: "end", transform: { type: "iso_date" } }, capacity: { path: "cap", transform: { type: "number" } },
      status: { path: "state", transform: { type: "enum", values: { active: "scheduled", cancelled: "canceled", done: "completed" } } },
      classTypeName: { path: "title" }, instructorName: { path: "coach" },
    },
  },
};

describe("mapping helpers", () => {
  it("path lookup is safe against prototype pollution", () => {
    expect(getPath({ a: { b: [1, { c: 2 }] } }, "a.b.1.c")).toBe(2);
    expect(getPath({}, "__proto__.polluted")).toBeUndefined();
    expect(getPath({ a: 1 }, "constructor.name")).toBeUndefined();
    expect(getPath({ a: 1 }, "a.b.c")).toBeUndefined();
  });
  it("lists every missing required field", () => {
    expect(missingFields("classes", undefined)).toContain("capacity");
    expect(missingFields("classes", classMapping.classes)).toEqual([]);
  });
});

describe("CSV", () => {
  it("parses quotes, escaped quotes, embedded newlines, CRLF and BOM", () => {
    const rows = parseCsv('﻿a,b,c\r\n1,"x, y","say ""hi"""\r\n2,"line1\nline2",z\r\n');
    expect(rows).toEqual([{ a: "1", b: "x, y", c: 'say "hi"' }, { a: "2", b: "line1\nline2", c: "z" }]);
  });
  it("rejects malformed or oversized input and duplicate headers", () => {
    expect(() => parseCsv('a,b\n"unterminated,1')).toThrow(/unterminated/);
    expect(() => parseCsv("a,a\n1,2")).toThrow(/duplicate/);
  });
  it("imports the documented template format and reports bad rows instead of dropping them", async () => {
    const csv = ["external_id,name,timezone", "L1,Studio One,America/Chicago", ",NoId,"].join("\n");
    const page = await new CsvImportProvider({ locations: csv }).list("locations", {});
    expect(page.items).toHaveLength(1);
    expect(page.rejected?.[0]).toMatch(/row 3/);
  });
  it("paginates large files", async () => {
    const csv = ["external_id,name", ...Array.from({ length: 5 }, (_, i) => `L${i},Studio ${i}`)].join("\n");
    const p = new CsvImportProvider({ locations: csv }, undefined, 2);
    const a = await p.list("locations", {});
    const b = await p.list("locations", { cursor: a.nextCursor });
    const c = await p.list("locations", { cursor: b.nextCursor });
    expect([a.items.length, b.items.length, c.items.length, c.nextCursor]).toEqual([2, 2, 1, null]);
  });
  it("has no support for resources without a file", async () => {
    const p = new CsvImportProvider({ locations: "external_id,name\nL1,A" });
    await expect(p.list("classes", {})).rejects.toBeInstanceOf(UnsupportedCapabilityError);
    expect(p.capabilities().resources.classes.support).toBe("unsupported");
  });
});
