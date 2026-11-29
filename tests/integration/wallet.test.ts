import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { jwtVerify, importSPKI } from "jose";
import { createTestDb } from "../helpers/db";
import { makeAppleTestCerts } from "../helpers/certs";
import { attendMany, enrolled, makeMember, makeOrg, NOW, type TestOrg } from "../helpers/fixtures";
import type { Database } from "@/lib/database/types";
import { processAttendanceEvent } from "@/modules/loyalty/service";
import { generateApplePass, WalletNotConfiguredError, appleCredentialsFromEnv } from "@/modules/wallet/apple";
import { contentHash, passAuthToken, solidPng, type PassContent } from "@/modules/wallet/pass-content";
import { MockApnsClient } from "@/modules/wallet/apns";
import { ensureWalletPass, getPassFile, listUpdatedSerials, loadPassContent, notifyPassUpdates, registerDevice, unregisterDevice } from "@/modules/wallet/service";
import { buildLoyaltyClass, buildLoyaltyObject, GoogleWalletClient, googleCredentialsFromEnv, signSaveToWalletUrl } from "@/modules/wallet/google";
import { updateGooglePasses } from "@/modules/wallet/google-updates";
import { walletCapabilities } from "@/modules/wallet/capabilities";
import { getEnv } from "@/config/env";

/** Minimal ZIP reader (stored + deflate entries) to inspect the generated archive. */
function unzip(buf: Buffer): Record<string, Buffer> {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Record<string, Buffer> = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString();
    const ln = buf.readUInt16LE(lho + 26), le = buf.readUInt16LE(lho + 28);
    const data = buf.subarray(lho + 30 + ln + le, lho + 30 + ln + le + csize);
    out[name] = method === 8 ? inflateRawSync(data) : Buffer.from(data);
    p += 46 + nlen + elen + clen;
  }
  return out;
}

const content: PassContent = {
  organizationName: "Oak Cliff Pilates", shortName: "OCP", backgroundHex: "#1b3a2f", accentHex: "#e8b04a", memberFirstName: "Ava", accountCode: "OAK-7K3M9Q",
  lifetimeStamps: 14, cycleNumber: 2, cycleStamps: 4, cycleLength: 10, nextReward: { name: "Grip socks", stampsAway: 1 }, availableRewards: 1,
  supportEmail: "hello@example.test", termsUrl: "https://www.oakcliffpilates.com/terms", termsText: "Demo terms.",
};

describe("Apple Wallet pass generation", () => {
  const certs = makeAppleTestCerts();
  const base = { serialNumber: "abc123serial", content, webServiceBase: "https://app.example.test/api/wallet/apple", credentials: certs };

  it("refuses to produce a pass without signing credentials (never an unsigned pass)", () => {
    expect(() => generateApplePass({ ...base, credentials: { ...certs, signerPrivateKey: "" } })).toThrow(WalletNotConfiguredError);
    expect(() => generateApplePass({ ...base, credentials: { ...certs, wwdrCertificate: "" } })).toThrow(WalletNotConfiguredError);
    expect(() => generateApplePass({ ...base, credentials: undefined as never })).toThrow();
    expect(appleCredentialsFromEnv({ ...getEnv({}) })).toBeNull();
  });

  it("requires an https web service URL (Apple requirement)", () => {
    expect(() => generateApplePass({ ...base, webServiceBase: "http://insecure.test/api" })).toThrow(/https/);
  });

  const file = generateApplePass(base);
  const entries = unzip(file);
  const pass = JSON.parse(entries["pass.json"].toString());

  it("contains the required files and a manifest whose SHA-1 hashes match every file", () => {
    expect(Object.keys(entries).sort()).toEqual(expect.arrayContaining(["pass.json", "manifest.json", "signature", "icon.png", "icon@2x.png", "logo.png"]));
    const manifest = JSON.parse(entries["manifest.json"].toString()) as Record<string, string>;
    for (const [name, hash] of Object.entries(manifest)) expect(createHash("sha1").update(entries[name]).digest("hex"), name).toBe(hash);
    expect(Object.keys(manifest)).not.toContain("signature");
  });

  it("has a detached PKCS#7 signature that verifies over the manifest (OpenSSL)", () => {
    let hasOpenssl = true;
    try { execFileSync("openssl", ["version"]); } catch { hasOpenssl = false; }
    if (!hasOpenssl) return; // environments without openssl skip this cryptographic check
    const dir = mkdtempSync(path.join(tmpdir(), "pkpass-"));
    writeFileSync(path.join(dir, "signature"), entries["signature"]);
    writeFileSync(path.join(dir, "manifest.json"), entries["manifest.json"]);
    const res = execFileSync("openssl", ["smime", "-verify", "-inform", "DER", "-in", path.join(dir, "signature"), "-content", path.join(dir, "manifest.json"), "-noverify", "-binary", "-out", path.join(dir, "out")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    expect(res).toBe(""); // openssl prints "Verification successful" to stderr and exits 0
    // tampering with the manifest must break the signature
    writeFileSync(path.join(dir, "manifest.json"), Buffer.concat([entries["manifest.json"], Buffer.from(" ")]));
    expect(() => execFileSync("openssl", ["smime", "-verify", "-inform", "DER", "-in", path.join(dir, "signature"), "-content", path.join(dir, "manifest.json"), "-noverify", "-binary", "-out", path.join(dir, "out2")], { stdio: "pipe" })).toThrow();
  });

  it("pass.json carries identity, web-service wiring, QR barcode, stamp progress and next reward", () => {
    expect(pass).toMatchObject({
      formatVersion: 1, passTypeIdentifier: "pass.test.ocp", teamIdentifier: "TEAM123456", serialNumber: "abc123serial", organizationName: "Oak Cliff Pilates",
      webServiceURL: "https://app.example.test/api/wallet/apple", authenticationToken: passAuthToken("abc123serial"),
    });
    expect(pass.authenticationToken.length).toBeGreaterThanOrEqual(16);
    expect(pass.barcodes[0]).toMatchObject({ format: "PKBarcodeFormatQR", message: "OAK-7K3M9Q" });
    expect(pass.storeCard.primaryFields[0]).toMatchObject({ label: "STAMPS", value: "4 / 10" });
    expect(JSON.stringify(pass.storeCard.secondaryFields)).toContain("Grip socks: 1 more stamp");
    expect(JSON.stringify(pass.storeCard.backFields)).toContain("hello@example.test");
    expect(JSON.stringify(pass.storeCard.backFields)).toContain("https://www.oakcliffpilates.com/terms");
  });

  it("pass auth tokens are deterministic per serial, unique across serials", () => {
    expect(passAuthToken("a")).toBe(passAuthToken("a"));
    expect(passAuthToken("a")).not.toBe(passAuthToken("b"));
  });

  it("generated PNG assets are valid PNGs", () => {
    const png = solidPng(29, 29, [27, 58, 47]);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(29);
  });
});

describe("PassKit web service + change notifications", () => {
  let db: Database;
  let org: TestOrg;
  let member: string;
  const PT = "pass.test.ocp";
  beforeAll(async () => {
    db = await createTestDb();
    org = await makeOrg(db);
    member = await makeMember(db, org.orgId);
    await enrolled(db, org.orgId, member);
    for (const id of await attendMany(db, { orgId: org.orgId, memberId: member, locId: org.locId, count: 3 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: org.orgId, attendanceEventId: id, now: NOW }));
  });
  afterAll(async () => db.close());
  const token = "a".repeat(64).slice(0, 32) + "00";

  it("builds pass content from the real loyalty card", async () => {
    const c = (await loadPassContent(db, org.orgId, member))!;
    expect(c).toMatchObject({ lifetimeStamps: 3, cycleStamps: 3, cycleLength: 10, availableRewards: 0, nextReward: { stampsAway: 2 } });
    expect(await loadPassContent(db, org.orgId, (await makeMember(db, org.orgId)))).toBeNull(); // not enrolled => no pass
  });

  it("registers, re-registers and unregisters devices with strict authentication", async () => {
    const pass = await ensureWalletPass(db, { organizationId: org.orgId, memberId: member, platform: "apple" });
    expect((await ensureWalletPass(db, { organizationId: org.orgId, memberId: member, platform: "apple" })).id).toBe(pass.id); // idempotent
    const auth = `ApplePass ${passAuthToken(pass.serial_number)}`;
    const reg = (over: Partial<Parameters<typeof registerDevice>[1]> = {}) => registerDevice(db, { deviceId: "device-lib-0001", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth, pushToken: "ab".repeat(32), ...over });
    expect((await reg()).status).toBe(201);
    expect((await reg()).status).toBe(200);
    expect((await reg({ authHeader: `ApplePass ${token}` })).status).toBe(401);
    expect((await reg({ authHeader: null })).status).toBe(401);
    expect((await reg({ serial: "unknown-serial" })).status).toBe(404);
    expect((await reg({ passTypeId: "pass.other" })).status).toBe(404);
    expect((await reg({ pushToken: "not-hex!" })).status).toBe(400);
    expect((await unregisterDevice(db, { deviceId: "device-lib-0001", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: `ApplePass ${token}` })).status).toBe(401);
    expect((await unregisterDevice(db, { deviceId: "device-lib-0001", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth })).status).toBe(200);
    expect((await db.query("select 1 from wallet_devices where pass_id=$1", [pass.id])).rowCount).toBe(0);
  });

  it("lists changed serials since a tag, and serves the pass with If-Modified-Since / 304", async () => {
    const pass = await ensureWalletPass(db, { organizationId: org.orgId, memberId: member, platform: "apple" });
    const auth = `ApplePass ${passAuthToken(pass.serial_number)}`;
    await registerDevice(db, { deviceId: "device-lib-0002", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth, pushToken: "cd".repeat(32) });
    const first = await listUpdatedSerials(db, { deviceId: "device-lib-0002", passTypeId: PT, expectedPassTypeId: PT, since: null });
    expect(first.status).toBe(200);
    const tag = (first.body as { lastUpdated: string; serialNumbers: string[] }).lastUpdated;
    expect((first.body as { serialNumbers: string[] }).serialNumbers).toEqual([pass.serial_number]);
    expect((await listUpdatedSerials(db, { deviceId: "device-lib-0002", passTypeId: PT, expectedPassTypeId: PT, since: tag })).status).toBe(204);
    expect((await listUpdatedSerials(db, { deviceId: "unknown-device", passTypeId: PT, expectedPassTypeId: PT, since: null })).status).toBe(204);

    const build = async () => Buffer.from("PKPASS");
    const got = await getPassFile(db, { passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth, ifModifiedSince: null, build });
    expect(got).toMatchObject({ status: 200, headers: { "Content-Type": "application/vnd.apple.pkpass" } });
    const lm = got.headers!["Last-Modified"];
    expect((await getPassFile(db, { passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth, ifModifiedSince: lm, build })).status).toBe(304);
    expect((await getPassFile(db, { passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: `ApplePass ${token}`, ifModifiedSince: null, build })).status).toBe(401);
  });

  it("pushes to registered devices only when the visible content really changed", async () => {
    const o = await makeOrg(db);
    const m = await makeMember(db, o.orgId);
    await enrolled(db, o.orgId, m);
    const pass = await ensureWalletPass(db, { organizationId: o.orgId, memberId: m, platform: "apple" });
    const auth = `ApplePass ${passAuthToken(pass.serial_number)}`;
    await registerDevice(db, { deviceId: "device-lib-0003", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: auth, pushToken: "ef".repeat(32) });
    const apns = new MockApnsClient();

    const first = await notifyPassUpdates(db, { organizationId: o.orgId, passTypeId: PT, apns, now: NOW });
    expect(first).toMatchObject({ checked: 1, changed: 0, pushed: 0 }); // first sighting records the baseline only
    expect(await notifyPassUpdates(db, { organizationId: o.orgId, passTypeId: PT, apns, now: NOW })).toMatchObject({ changed: 0, pushed: 0 }); // nothing changed => no push

    for (const id of await attendMany(db, { orgId: o.orgId, memberId: m, locId: o.locId, count: 1 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: o.orgId, attendanceEventId: id, now: NOW }));
    const afterStamp = await notifyPassUpdates(db, { organizationId: o.orgId, passTypeId: PT, apns, now: new Date(NOW.getTime() + 60_000) });
    expect(afterStamp).toMatchObject({ changed: 1, pushed: 1, mode: "mock" });
    expect(apns.sent).toEqual([{ pushToken: "ef".repeat(32), passTypeIdentifier: PT }]);
    const row = (await db.query<{ pass_version: number }>("select pass_version from wallet_passes where id=$1", [pass.id])).rows[0];
    expect(row.pass_version).toBe(3); // baseline bump + change bump + creation default
    // the updated serial is now reported to the device
    const upd = await listUpdatedSerials(db, { deviceId: "device-lib-0003", passTypeId: PT, expectedPassTypeId: PT, since: String(NOW.getTime()) });
    expect(upd.status).toBe(200);
  });

  it("unregisters devices that answer 410 Gone", async () => {
    const o = await makeOrg(db);
    const m = await makeMember(db, o.orgId);
    await enrolled(db, o.orgId, m);
    const pass = await ensureWalletPass(db, { organizationId: o.orgId, memberId: m, platform: "apple" });
    await registerDevice(db, { deviceId: "device-lib-0004", passTypeId: PT, expectedPassTypeId: PT, serial: pass.serial_number, authHeader: `ApplePass ${passAuthToken(pass.serial_number)}`, pushToken: "12".repeat(32) });
    const apns = new MockApnsClient();
    apns.gone.add("12".repeat(32));
    await notifyPassUpdates(db, { organizationId: o.orgId, passTypeId: PT, apns, now: NOW });
    for (const id of await attendMany(db, { orgId: o.orgId, memberId: m, locId: o.locId, count: 1 }))
      await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: o.orgId, attendanceEventId: id, now: NOW }));
    const r = await notifyPassUpdates(db, { organizationId: o.orgId, passTypeId: PT, apns, now: new Date(NOW.getTime() + 1000) });
    expect(r).toMatchObject({ pushed: 1, unregistered: 1 });
    expect((await db.query("select 1 from wallet_devices where pass_id=$1", [pass.id])).rowCount).toBe(0);
  });

  it("content hash ignores nothing visible and nothing invisible", () => {
    expect(contentHash(content)).toBe(contentHash({ ...content }));
    expect(contentHash({ ...content, cycleStamps: 5 })).not.toBe(contentHash(content));
    expect(contentHash({ ...content, nextReward: null })).not.toBe(contentHash(content));
  });
});

describe("Google Wallet", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const credentials = {
    issuerId: "3388000000012345678",
    serviceAccount: { client_email: "wallet@ocp-test.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
  };

  it("builds a loyalty class and a member-specific object with points, reward text and a QR barcode", () => {
    const cls = buildLoyaltyClass({ issuerId: credentials.issuerId, orgSlug: "oak-cliff", content, logoUrl: "https://www.oakcliffpilates.com/logo.png" });
    const obj = buildLoyaltyObject({ issuerId: credentials.issuerId, orgSlug: "oak-cliff", serial: "abc123", content });
    expect(cls).toMatchObject({ id: `${credentials.issuerId}.ocp_oak-cliff_loyalty`, hexBackgroundColor: "#1b3a2f", reviewStatus: "UNDER_REVIEW" });
    expect(obj).toMatchObject({ classId: cls.id, state: "ACTIVE", accountId: "OAK-7K3M9Q", loyaltyPoints: { balance: { string: "4 / 10" } }, barcode: { type: "QR_CODE", value: "OAK-7K3M9Q" } });
    expect(JSON.stringify(obj.textModulesData)).toContain("Grip socks");
    expect(obj.id.startsWith(`${credentials.issuerId}.`)).toBe(true);
  });

  it("signs a Save-to-Google-Wallet JWT that verifies against the service account's public key", async () => {
    const obj = buildLoyaltyObject({ issuerId: credentials.issuerId, orgSlug: "oak-cliff", serial: "abc123", content });
    const url = await signSaveToWalletUrl({ credentials, origins: ["https://app.example.test"], objects: [obj], now: NOW });
    expect(url.startsWith("https://pay.google.com/gp/v/save/")).toBe(true);
    const jwt = url.replace("https://pay.google.com/gp/v/save/", "");
    const key = await importSPKI(publicKey.export({ type: "spki", format: "pem" }).toString(), "RS256");
    const { payload, protectedHeader } = await jwtVerify(jwt, key, { currentDate: NOW });
    expect(protectedHeader.alg).toBe("RS256");
    expect(payload).toMatchObject({ iss: credentials.serviceAccount.client_email, aud: "google", typ: "savetowallet", origins: ["https://app.example.test"] });
    expect((payload.payload as { loyaltyObjects: { id: string }[] }).loyaltyObjects[0].id).toBe(obj.id);
  });

  it("refuses to sign without credentials: a preview is never turned into a link", async () => {
    await expect(signSaveToWalletUrl({ credentials: null, origins: [], objects: [] })).rejects.toThrow(WalletNotConfiguredError);
    expect(googleCredentialsFromEnv(getEnv({}))).toBeNull();
    expect(googleCredentialsFromEnv({ ...getEnv({}), GOOGLE_WALLET_ISSUER_ID: "1", GOOGLE_WALLET_SERVICE_ACCOUNT_JSON: "{not json" })).toBeNull();
  });

  it("updates points through the REST API with an OAuth token (request shape verified with a double)", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(url.includes("oauth2") ? { access_token: "ya29.test" } : { id: "ok" }), { status: 200 });
    }) as unknown as typeof fetch;
    await new GoogleWalletClient(credentials, impl).patchObject(`${credentials.issuerId}.abc123`, { loyaltyPoints: { balance: { int: 5 } } });
    expect(calls[0].url).toBe("https://oauth2.googleapis.com/token");
    expect(String(calls[0].init.body)).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
    expect(calls[1].url).toBe(`https://walletobjects.googleapis.com/walletobjects/v1/loyaltyObject/${encodeURIComponent(`${credentials.issuerId}.abc123`)}`);
    expect(calls[1].init.method).toBe("PATCH");
    expect((calls[1].init.headers as Record<string, string>).Authorization).toBe("Bearer ya29.test");
  });

  it("updateGooglePasses patches only passes whose content changed and retries failures later", async () => {
    const db = await createTestDb();
    try {
      const o = await makeOrg(db);
      const m = await makeMember(db, o.orgId);
      await enrolled(db, o.orgId, m);
      const pass = await ensureWalletPass(db, { organizationId: o.orgId, memberId: m, platform: "google" });
      const patches: string[] = [];
      let fail = false;
      const client = { patchObject: async (id: string) => { if (fail) throw new Error("boom"); patches.push(id); } } as unknown as GoogleWalletClient;
      const run = () => updateGooglePasses(db, { organizationId: o.orgId, orgSlug: "t", credentials, client, now: NOW });
      expect(await run()).toMatchObject({ checked: 1, updated: 1 }); // first sync pushes the baseline
      expect(await run()).toMatchObject({ updated: 0 }); // unchanged => nothing sent
      for (const id of await attendMany(db, { orgId: o.orgId, memberId: m, locId: o.locId, count: 1 })) await db.transaction((tx) => processAttendanceEvent(tx, { organizationId: o.orgId, attendanceEventId: id, now: NOW }));
      fail = true;
      expect(await run()).toMatchObject({ updated: 0, failed: 1 });
      fail = false;
      expect(await run()).toMatchObject({ updated: 1, failed: 0 }); // the failed update is retried next run
      expect(patches).toHaveLength(2);
      expect(patches[0]).toContain(pass.serial_number);
    } finally {
      await db.close();
    }
  });
});

describe("capabilities are honest", () => {
  it("report preview (not live) without credentials and the live switch", () => {
    const env = getEnv({});
    const c = walletCapabilities(env);
    expect(c.apple).toMatchObject({ available: false, mode: "preview" });
    expect(c.google).toMatchObject({ available: false, mode: "preview" });
    expect(c.apple.reason).toMatch(/not configured/);
  });
  it("credentials alone are not enough: WALLET_LIVE_ENABLED must also be on", () => {
    const certs = makeAppleTestCerts();
    const env = { ...getEnv({}), APPLE_PASS_TYPE_IDENTIFIER: certs.passTypeIdentifier, APPLE_TEAM_IDENTIFIER: certs.teamIdentifier, APPLE_PASS_CERTIFICATE: certs.signerCertificate, APPLE_PASS_PRIVATE_KEY: certs.signerPrivateKey, APPLE_WWDR_CERTIFICATE: certs.wwdrCertificate };
    expect(walletCapabilities(env).apple).toMatchObject({ available: false });
    expect(walletCapabilities(env).apple.reason).toMatch(/WALLET_LIVE_ENABLED/);
    expect(walletCapabilities({ ...env, WALLET_LIVE_ENABLED: true }).apple).toMatchObject({ available: true, mode: "live" });
  });
});
