import { z } from "zod";
import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";

/**
 * Switches an organization's message provider between MOCK and LIVE. Going live is only one of the gates: the app also needs
 * MESSAGING_ENABLED=true and the provider's credentials in its environment (src/modules/notifications/resolve.ts), and
 * promotional messages additionally need the organization's promotional-sending switch. Every change is audited.
 */
export const setConnectionSchema = z.object({
  organizationSlug: z.string().min(2),
  provider: z.enum(["resend", "twilio"]),
  mode: z.enum(["live", "mock"]),
});
export type SetConnectionInput = z.input<typeof setConnectionSchema>;

export async function setMessagingConnection(db: Database, raw: SetConnectionInput): Promise<{ provider: string; mode: string; status: string }> {
  const i = setConnectionSchema.parse(raw);
  return db.transaction(async (tx) => {
    const org = await tx.query<{ id: string; is_demo: boolean }>("select id, is_demo from organizations where slug = $1", [i.organizationSlug]);
    if (!org.rows[0]) throw new Error(`No organization with slug "${i.organizationSlug}"`);
    if (org.rows[0].is_demo && i.mode === "live") throw new Error("A demonstration organization can never be switched to a live provider");
    const status = i.mode === "live" ? "connected" : "disabled";
    await tx.query(
      `insert into integration_connections (organization_id, provider, mode, status) values ($1,$2,$3,$4)
       on conflict (organization_id, provider) do update set mode = excluded.mode, status = excluded.status`, [org.rows[0].id, i.provider, i.mode, status]);
    await audit(tx, { organizationId: org.rows[0].id, actor: SYSTEM, action: "integration.mode_changed", entityType: "integration", entityId: i.provider, metadata: { provider: i.provider, mode: i.mode } });
    return { provider: i.provider, mode: i.mode, status };
  });
}
