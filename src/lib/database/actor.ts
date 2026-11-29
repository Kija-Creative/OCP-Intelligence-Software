import type { Database, Queryable } from "./types";

/**
 * Who a database operation runs as.
 *  - staff:  an authenticated staff user. RLS applies (role `authenticated`).
 *  - member: an enrolled member with a verified secure-link session. RLS applies.
 *  - system: trusted server/job context (sync, scheduler, webhooks). Bypasses RLS,
 *            so every system query MUST filter by organization_id explicitly.
 */
export type Actor =
  | { kind: "staff"; userId: string }
  | { kind: "member"; memberId: string }
  | { kind: "system" };

export const SYSTEM: Actor = { kind: "system" };

/**
 * Runs `fn` in a transaction under the given actor. For staff/member actors the
 * transaction is switched to the unprivileged `authenticated` role with the actor
 * identity exposed to RLS policies through transaction-local settings, so a bug in
 * application code cannot read or write another tenant's rows.
 */
export async function withActor<T>(db: Database, actor: Actor, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    if (actor.kind !== "system") {
      await tx.query("select set_config('app.user_id', $1, true), set_config('app.member_id', $2, true)", [
        actor.kind === "staff" ? actor.userId : "",
        actor.kind === "member" ? actor.memberId : "",
      ]);
      await tx.query("set local role authenticated");
    }
    return fn(tx);
  });
}
