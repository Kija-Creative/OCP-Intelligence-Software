import type { Queryable } from "@/lib/database/types";
import type { Actor } from "@/lib/database/actor";

export interface AuditEntry {
  organizationId: string;
  actor: Actor;
  action: string;
  entityType?: string;
  entityId?: string;
  /** Identifiers and counts only: never message bodies, credentials or contact details. */
  metadata?: Record<string, unknown>;
}

/** Appends an immutable audit record (audit_logs rejects UPDATE/DELETE). */
export async function audit(tx: Queryable, e: AuditEntry): Promise<void> {
  await tx.query(
    `insert into audit_logs (organization_id, actor_type, actor_user_id, actor_member_id, action, entity_type, entity_id, metadata)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      e.organizationId,
      e.actor.kind === "system" ? "system" : e.actor.kind,
      e.actor.kind === "staff" ? e.actor.userId : null,
      e.actor.kind === "member" ? e.actor.memberId : null,
      e.action,
      e.entityType ?? null,
      e.entityId ?? null,
      JSON.stringify(e.metadata ?? {}),
    ],
  );
}
