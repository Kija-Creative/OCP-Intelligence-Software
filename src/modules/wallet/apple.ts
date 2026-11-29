import { PKPass } from "passkit-generator";
import { getEnv } from "@/config/env";
import { contentHash, hexToRgb, nextRewardLine, passAuthToken, rgbCss, solidPng, stampLine, type PassContent } from "./pass-content";

/**
 * Apple Wallet (.pkpass) generation with passkit-generator (MIT).
 *
 * A pass is ONLY produced with real signing material: Pass Type ID certificate + private key + Apple's
 * WWDR certificate. Without them `generateApplePass` throws, so an unsigned (non-functional) pass can
 * never be handed out as if it were a Wallet pass. Previews are rendered in HTML, not as .pkpass files.
 *
 * STATUS: verified in tests against a locally generated certificate chain (the produced archive has
 * a valid manifest and a verifiable detached PKCS#7 signature). NOT verified on a real iPhone: that
 * needs the owner's Apple Developer account (see INTEGRATIONS.md).
 */
export interface AppleCredentials {
  passTypeIdentifier: string;
  teamIdentifier: string;
  signerCertificate: string; // PEM
  signerPrivateKey: string; // PEM
  signerKeyPassphrase?: string;
  wwdrCertificate: string; // PEM
}

export class WalletNotConfiguredError extends Error {
  constructor(what: string) {
    super(`${what} is not configured: a signed pass cannot be issued.`);
  }
}

/** Reads credentials from the environment (PEM text, optionally base64-encoded). Null when incomplete. */
export function appleCredentialsFromEnv(env = getEnv()): AppleCredentials | null {
  const pem = (v: string | undefined) => (v ? (v.includes("BEGIN") ? v : Buffer.from(v, "base64").toString("utf8")) : undefined);
  const cert = pem(env.APPLE_PASS_CERTIFICATE);
  const key = pem(env.APPLE_PASS_PRIVATE_KEY);
  const wwdr = pem(env.APPLE_WWDR_CERTIFICATE);
  if (!env.APPLE_PASS_TYPE_IDENTIFIER || !env.APPLE_TEAM_IDENTIFIER || !cert || !key || !wwdr) return null;
  return { passTypeIdentifier: env.APPLE_PASS_TYPE_IDENTIFIER, teamIdentifier: env.APPLE_TEAM_IDENTIFIER, signerCertificate: cert, signerPrivateKey: key, signerKeyPassphrase: env.APPLE_PASS_CERT_PASSWORD, wwdrCertificate: wwdr };
}

export interface ApplePassRequest {
  serialNumber: string;
  content: PassContent;
  /** Base URL of this app's PassKit web service, e.g. https://app.example.com/api/wallet/apple (https required by Apple). */
  webServiceBase: string;
  credentials: AppleCredentials;
}

/** Builds and signs a .pkpass. Throws WalletNotConfiguredError without credentials. */
export function generateApplePass(req: ApplePassRequest): Buffer {
  const { credentials: c, content } = req;
  if (!c?.signerCertificate || !c.signerPrivateKey || !c.wwdrCertificate || !c.passTypeIdentifier || !c.teamIdentifier) throw new WalletNotConfiguredError("Apple Wallet signing credentials");
  if (!/^https:\/\//.test(req.webServiceBase)) throw new Error("Apple requires the pass web service URL to use https");

  const passJson = {
    formatVersion: 1,
    passTypeIdentifier: c.passTypeIdentifier,
    teamIdentifier: c.teamIdentifier,
    serialNumber: req.serialNumber,
    organizationName: content.organizationName,
    description: `${content.organizationName} loyalty card`,
    logoText: content.shortName,
    backgroundColor: rgbCss(content.backgroundHex),
    foregroundColor: "rgb(255,255,255)",
    labelColor: rgbCss(content.accentHex),
    webServiceURL: req.webServiceBase,
    authenticationToken: passAuthToken(req.serialNumber),
    barcodes: [{ format: "PKBarcodeFormatQR", message: content.accountCode, messageEncoding: "iso-8859-1", altText: content.accountCode }],
    storeCard: {
      headerFields: [{ key: "card", label: "CARD", value: String(content.cycleNumber) }],
      primaryFields: [{ key: "stamps", label: "STAMPS", value: stampLine(content) }],
      secondaryFields: [
        { key: "next", label: "NEXT REWARD", value: nextRewardLine(content), changeMessage: "%@" },
        { key: "rewards", label: "REWARDS READY", value: String(content.availableRewards), changeMessage: "Rewards ready: %@" },
      ],
      auxiliaryFields: [{ key: "member", label: "MEMBER", value: content.memberFirstName }],
      backFields: [
        { key: "lifetime", label: "Lifetime stamps", value: String(content.lifetimeStamps) },
        { key: "terms", label: "Terms", value: content.termsText },
        { key: "support", label: "Support", value: content.supportEmail },
        ...(content.termsUrl ? [{ key: "termsurl", label: "Full terms", value: content.termsUrl }] : []),
      ],
    },
  };

  const [r, g, b] = hexToRgb(content.backgroundHex);
  const png = (s: number) => solidPng(s, s, [r, g, b]); // placeholder artwork until org assets are uploaded
  const pass = new PKPass(
    {
      "pass.json": Buffer.from(JSON.stringify(passJson)),
      "icon.png": png(29), "icon@2x.png": png(58), "icon@3x.png": png(87),
      "logo.png": png(50), "logo@2x.png": png(100),
    },
    { wwdr: c.wwdrCertificate, signerCert: c.signerCertificate, signerKey: c.signerPrivateKey, signerKeyPassphrase: c.signerKeyPassphrase },
  );
  return pass.getAsBuffer();
}

export { contentHash };
