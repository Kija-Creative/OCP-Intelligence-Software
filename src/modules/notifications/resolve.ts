import type { Database } from "@/lib/database/types";
import { getEnv } from "@/config/env";
import { getProviders, type ProviderSet } from "./providers";
import { ResendEmailProvider, TwilioSmsProvider } from "./live-providers";

/**
 * Chooses the providers for an organization. DEFAULT = MOCKS (nothing external can be sent).
 * A live adapter is returned only when ALL of these hold:
 *   1. MESSAGING_ENABLED=true in the environment
 *   2. the organization has a connection row for that provider with mode "live" and status "connected"
 *   3. the provider's credentials are present in the environment
 * and dispatch additionally requires the organization's `promotional_sending_enabled` flag for
 * promotional messages. Credentials come from environment variables (single-tenant live use);
 * per-organization encrypted credentials are a documented follow-up.
 */
export async function resolveProviders(db: Database, organizationId: string, appUrl = process.env.NEXT_PUBLIC_APP_URL): Promise<ProviderSet> {
  const providers: ProviderSet = { ...getProviders() };
  const env = getEnv();
  if (!env.MESSAGING_ENABLED) return providers;

  const { rows } = await db.query<{ provider: string; mode: string; status: string; slug: string }>(
    `select c.provider, c.mode, c.status, o.slug from integration_connections c join organizations o on o.id = c.organization_id
      where c.organization_id = $1 and c.provider in ('resend', 'twilio')`, [organizationId]);
  const live = (p: string) => rows.find((r) => r.provider === p && r.mode === "live" && r.status === "connected");

  if (live("resend") && env.RESEND_API_KEY && env.EMAIL_FROM_ADDRESS) providers.email = new ResendEmailProvider({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM_ADDRESS });
  if (live("twilio") && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_MESSAGING_SERVICE_SID) {
    const slug = live("twilio")!.slug;
    providers.sms = new TwilioSmsProvider({
      accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN, messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID,
      statusCallback: appUrl ? `${appUrl}/api/webhooks/twilio/${slug}` : undefined,
    });
  }
  return providers;
}
