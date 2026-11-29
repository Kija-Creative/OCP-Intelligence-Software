import { createHash, createHmac } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { deriveKey } from "@/lib/security/crypto";

/**
 * Platform-neutral content of a member's loyalty pass. Both Apple and Google passes are built
 * from this one structure, and a content hash decides whether a pass actually changed (so devices
 * are only notified when something real is different).
 */
export interface PassContent {
  organizationName: string;
  shortName: string;
  /** Brand hex colours (#rrggbb). */
  backgroundHex: string;
  accentHex: string;
  memberFirstName: string;
  accountCode: string;
  lifetimeStamps: number;
  cycleNumber: number;
  cycleStamps: number;
  cycleLength: number;
  nextReward: { name: string; stampsAway: number } | null;
  availableRewards: number;
  supportEmail: string;
  termsUrl: string | null;
  termsText: string;
}

export const stampLine = (c: PassContent) => `${c.cycleStamps} / ${c.cycleLength}`;
export const nextRewardLine = (c: PassContent) =>
  c.nextReward ? `${c.nextReward.name}: ${c.nextReward.stampsAway} more stamp${c.nextReward.stampsAway === 1 ? "" : "s"}` : "All rewards unlocked on this card";

/** Stable hash of everything a member can see on the pass. */
export function contentHash(c: PassContent): string {
  return createHash("sha256")
    .update(JSON.stringify([c.lifetimeStamps, c.cycleNumber, c.cycleStamps, c.nextReward, c.availableRewards, c.memberFirstName, c.organizationName, c.termsText, c.supportEmail, c.termsUrl]))
    .digest("hex");
}

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error("Invalid hex colour");
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export const rgbCss = (hex: string) => `rgb(${hexToRgb(hex).join(",")})`;

/**
 * Deterministic per-pass authentication token (>=16 chars, as PassKit requires). Derived by HMAC
 * from the serial number, so a regenerated pass carries the SAME token the device registered with,
 * without storing the token itself (only its hash is stored, for rotation/audit).
 */
export function passAuthToken(serial: string): string {
  return createHmac("sha256", deriveKey("wallet-pass-auth")).update(serial).digest("hex").slice(0, 40);
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder for generated solid-colour icon assets (no image dependency).
// ---------------------------------------------------------------------------
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
}

/** A valid RGB PNG filled with one colour. Placeholder branding until the organization uploads artwork. */
export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
