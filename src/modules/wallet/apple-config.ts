import { getEnv } from "@/config/env";
import { appleCredentialsFromEnv, type AppleCredentials } from "./apple";

/** Apple web-service configuration, or null when issuing must be refused (no credentials / not live). */
export function appleWebService(env = getEnv()): { credentials: AppleCredentials; passTypeId: string; base: string } | null {
  if (!env.WALLET_LIVE_ENABLED) return null;
  const credentials = appleCredentialsFromEnv(env);
  if (!credentials || !env.NEXT_PUBLIC_APP_URL) return null;
  return { credentials, passTypeId: credentials.passTypeIdentifier, base: `${env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "")}/api/wallet/apple` };
}
