import { createPrivateKey } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { z } from "zod";
import { getEnv } from "@/config/env";
import { nextRewardLine, stampLine, type PassContent } from "./pass-content";
import { WalletNotConfiguredError } from "./apple";

/**
 * Google Wallet loyalty cards: class + object JSON, "Save to Google Wallet" signed JWT links and
 * REST updates. Written against Google's public Wallet Objects documentation and verified in tests
 * with a locally generated RSA key (the JWT verifies against its public key; REST calls use a
 * recorded-shape fetch double). NOT verified against a real issuer account: that needs the owner's
 * Google Wallet issuer ID and service account (see INTEGRATIONS.md).
 *
 * Without credentials nothing here produces a link or contacts Google: callers show the browser card.
 */
const serviceAccountSchema = z.object({ client_email: z.string().email(), private_key: z.string().includes("PRIVATE KEY") });
export type GoogleServiceAccount = z.infer<typeof serviceAccountSchema>;

export interface GoogleCredentials { issuerId: string; serviceAccount: GoogleServiceAccount }

export function googleCredentialsFromEnv(env = getEnv()): GoogleCredentials | null {
  if (!env.GOOGLE_WALLET_ISSUER_ID || !env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON) return null;
  try {
    const raw = env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON.trim();
    const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    return { issuerId: env.GOOGLE_WALLET_ISSUER_ID, serviceAccount: serviceAccountSchema.parse(JSON.parse(json)) };
  } catch {
    return null;
  }
}

export const classId = (issuerId: string, orgSlug: string) => `${issuerId}.ocp_${orgSlug.replace(/[^a-zA-Z0-9_-]/g, "_")}_loyalty`;
export const objectId = (issuerId: string, serial: string) => `${issuerId}.${serial.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

export function buildLoyaltyClass(i: { issuerId: string; orgSlug: string; content: PassContent; logoUrl: string | null }) {
  return {
    id: classId(i.issuerId, i.orgSlug),
    issuerName: i.content.organizationName,
    programName: `${i.content.organizationName} Stamp Card`,
    ...(i.logoUrl ? { programLogo: { sourceUri: { uri: i.logoUrl }, contentDescription: { defaultValue: { language: "en-US", value: i.content.organizationName } } } } : {}),
    hexBackgroundColor: i.content.backgroundHex,
    reviewStatus: "UNDER_REVIEW",
    countryCode: "US",
  };
}

export function buildLoyaltyObject(i: { issuerId: string; orgSlug: string; serial: string; content: PassContent }) {
  const c = i.content;
  return {
    id: objectId(i.issuerId, i.serial),
    classId: classId(i.issuerId, i.orgSlug),
    state: "ACTIVE",
    accountId: c.accountCode,
    accountName: c.memberFirstName,
    loyaltyPoints: { label: "Stamps", balance: { string: stampLine(c) } },
    secondaryLoyaltyPoints: { label: "Rewards ready", balance: { int: c.availableRewards } },
    textModulesData: [
      { id: "next", header: "Next reward", body: nextRewardLine(c) },
      { id: "terms", header: "Terms", body: c.termsText },
    ],
    barcode: { type: "QR_CODE", value: c.accountCode, alternateText: c.accountCode },
  };
}

/** Signed "Save to Google Wallet" link. Requires real service-account credentials. */
export async function signSaveToWalletUrl(i: { credentials: GoogleCredentials | null; origins: string[]; classes?: object[]; objects: object[]; now?: Date }): Promise<string> {
  if (!i.credentials) throw new WalletNotConfiguredError("Google Wallet issuer credentials");
  const key = await importPKCS8(createPrivateKey(i.credentials.serviceAccount.private_key).export({ type: "pkcs8", format: "pem" }).toString(), "RS256");
  const jwt = await new SignJWT({
    iss: i.credentials.serviceAccount.client_email, aud: "google", typ: "savetowallet", origins: i.origins,
    payload: { ...(i.classes?.length ? { loyaltyClasses: i.classes } : {}), loyaltyObjects: i.objects },
  }).setProtectedHeader({ alg: "RS256", typ: "JWT" }).setIssuedAt(Math.floor((i.now ?? new Date()).getTime() / 1000)).sign(key);
  return `https://pay.google.com/gp/v/save/${jwt}`;
}

/** Minimal REST client for updating issued objects (points, state). */
export class GoogleWalletClient {
  constructor(private creds: GoogleCredentials, private fetchImpl: typeof fetch = fetch) {}

  private async accessToken(now = new Date()): Promise<string> {
    const key = await importPKCS8(createPrivateKey(this.creds.serviceAccount.private_key).export({ type: "pkcs8", format: "pem" }).toString(), "RS256");
    const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/wallet_object.issuer" })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" }).setIssuer(this.creds.serviceAccount.client_email).setAudience("https://oauth2.googleapis.com/token")
      .setIssuedAt(Math.floor(now.getTime() / 1000)).setExpirationTime(Math.floor(now.getTime() / 1000) + 3600).sign(key);
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
    if (!res.ok) throw new Error(`Google token exchange failed (HTTP ${res.status})`);
    const j = (await res.json()) as { access_token?: string };
    if (!j.access_token) throw new Error("Google token exchange returned no token");
    return j.access_token;
  }

  /** PATCH changed fields of an existing loyalty object (e.g. new stamp balance). */
  async patchObject(id: string, patch: object): Promise<void> {
    const token = await this.accessToken();
    const res = await this.fetchImpl(`https://walletobjects.googleapis.com/walletobjects/v1/loyaltyObject/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`Google Wallet object update failed (HTTP ${res.status})`);
  }
}
