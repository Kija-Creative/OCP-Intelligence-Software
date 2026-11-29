import { getEnv } from "@/config/env";

/**
 * What wallet issuance can honestly do in THIS deployment. A pass is only "live" when the
 * platform credentials exist AND WALLET_LIVE_ENABLED is set. Otherwise the portal shows a
 * clearly labelled preview and the browser-based card: it never pretends a preview is a pass.
 */
export interface WalletCapability {
  available: boolean;
  mode: "live" | "preview";
  reason: string;
}

export function walletCapabilities(env = getEnv()): { apple: WalletCapability; google: WalletCapability } {
  const live = env.WALLET_LIVE_ENABLED;
  const apple = Boolean(env.APPLE_PASS_TYPE_IDENTIFIER && env.APPLE_TEAM_IDENTIFIER && env.APPLE_PASS_CERTIFICATE && env.APPLE_PASS_PRIVATE_KEY && env.APPLE_WWDR_CERTIFICATE);
  const google = Boolean(env.GOOGLE_WALLET_ISSUER_ID && env.GOOGLE_WALLET_SERVICE_ACCOUNT_JSON);
  return {
    apple: apple && live
      ? { available: true, mode: "live", reason: "Apple Wallet signing credentials are configured." }
      : { available: false, mode: "preview", reason: apple ? "Credentials present but WALLET_LIVE_ENABLED is off." : "Apple Wallet signing credentials (Pass Type ID certificate) are not configured." },
    google: google && live
      ? { available: true, mode: "live", reason: "Google Wallet issuer credentials are configured." }
      : { available: false, mode: "preview", reason: google ? "Credentials present but WALLET_LIVE_ENABLED is off." : "Google Wallet issuer account and service credentials are not configured." },
  };
}
