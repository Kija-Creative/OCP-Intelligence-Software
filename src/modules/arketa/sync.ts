import { randomUUID } from "node:crypto";
import type { Database, Queryable } from "@/lib/database/types";
import { addDays } from "@/lib/time";
import { sha256 } from "@/lib/security/crypto";
import { logger } from "@/lib/logging/logger";
import { ProviderError, UnsupportedCapabilityError } from "./errors";
import type { Resource, ResourceMap, StudioProvider } from "./types";

/**
 * Provider-neutral synchronisation engine.
 *
 *  - every page is committed in its own transaction together with its checkpoint, so an
 *    interrupted run resumes from the last committed page (nothing is re-fetched or lost)
 *  - all writes are upserts keyed by (organization_id, source, external_id): re-running,
 *    overlapping runs and duplicate records are harmless
 *  - records that cannot be stored are recorded in failed_events with a reason: never dropped silently
 *  - a bounded page budget returns `complete: false` + the cursor instead of running unbounded; the
 *    scheduler continues the job on the next tick
 *  - READ-ONLY toward the source: nothing here ever writes back to the studio system
 */

export interface SyncRequest {
  organizationId: string;
  connectionId: string;
  provider: StudioProvider;
  resource: Resource;
  from?: Date;
  to?: Date;
  /** Incremental: only records changed since (where the source supports it). */
  since?: Date;
  /** Per-class resources: restrict to these classes (default = recently synced classes in the window). */
  classExternalIds?: string[];
  maxPages?: number;
  pageSize?: number;
  /** Ignore any saved cursor and start from the beginning. */
  fresh?: boolean;
  now?: Date;
  correlationId?: string;
}

export interface SyncStats {
  resource: Resource;
  syncJobId: string;
  pages: number;
  fetched: number;
  upserted: number;
  rejected: number;
  complete: boolean;
  cursor: string | null;
  skipped?: string;
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "item";
const slugFor = (name: string, externalId: string) => `${slugify(name)}-${sha256(externalId).slice(0, 6)}`;
const httpsOrNull = (u: string | null | undefined) => {
  if (!u) return null;
  try {
    return new URL(u).protocol === "https:" ? u : null;
  } catch {
    return null;
  }
};

type IdMap = Map<string, string>;
const lookup = async (tx: Queryable, table: string, org: string, source: string, ids: string[]): Promise<IdMap> => {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; external_id: string }>(
    `select id, external_id from ${table} where organization_id = $1 and source = $2 and external_id = any($3::text[])`, [org, source, [...new Set(ids)]]);
  return new Map(rows.map((r) => [r.external_id, r.id]));
};

interface Ctx { tx: Queryable; org: string; source: string }
type Failure = { externalId: string; reason: string };

// ---------------------------------------------------------------------------
// Upserters (one per resource). Return the external ids that were stored / refused.
// ---------------------------------------------------------------------------

async function upsertLocations({ tx, org, source }: Ctx, items: ResourceMap["locations"][]) {
  for (const l of items)
    await tx.query(
      `insert into locations (organization_id, source, external_id, name, slug, timezone) values ($1,$2,$3,$4,$5,$6)
       on conflict (organization_id, source, external_id) do update set name = excluded.name, timezone = coalesce(excluded.timezone, locations.timezone)`,
      [org, source, l.externalId, l.name, slugFor(l.name, l.externalId), l.timezone ?? null]);
  return { stored: items.map((i) => i.externalId), failed: [] as Failure[] };
}

async function upsertRooms(c: Ctx, items: ResourceMap["rooms"][]) {
  const locs = await lookup(c.tx, "locations", c.org, c.source, items.map((i) => i.locationExternalId));
  const failed: Failure[] = [];
  const stored: string[] = [];
  for (const r of items) {
    const loc = locs.get(r.locationExternalId);
    if (!loc) { failed.push({ externalId: r.externalId, reason: "location_not_synced" }); continue; }
    await c.tx.query(
      `insert into rooms (organization_id, location_id, source, external_id, name, capacity) values ($1,$2,$3,$4,$5,$6)
       on conflict (organization_id, source, external_id) do update set name = excluded.name, capacity = excluded.capacity, location_id = excluded.location_id`,
      [c.org, loc, c.source, r.externalId, r.name, r.capacity ?? null]);
    stored.push(r.externalId);
  }
  return { stored, failed };
}

async function upsertClients(c: Ctx, items: ResourceMap["clients"][]) {
  const locs = await lookup(c.tx, "locations", c.org, c.source, items.map((i) => i.preferredLocationExternalId).filter((x): x is string => Boolean(x)));
  for (const m of items)
    // Never touches consent, exclusion, demo flags or auth links: those are ours, not the source's.
    await c.tx.query(
      `insert into members (organization_id, source, external_id, first_name, last_name, email, phone, joined_at, preferred_location_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (organization_id, source, external_id) do update set first_name = excluded.first_name, last_name = excluded.last_name,
         email = excluded.email, phone = excluded.phone, joined_at = coalesce(excluded.joined_at, members.joined_at),
         preferred_location_id = coalesce(excluded.preferred_location_id, members.preferred_location_id)`,
      [c.org, c.source, m.externalId, m.firstName, m.lastName ?? "", m.email ?? null, m.phone ?? null, m.joinedAt?.toISOString() ?? null,
        m.preferredLocationExternalId ? locs.get(m.preferredLocationExternalId) ?? null : null]);
  return { stored: items.map((i) => i.externalId), failed: [] as Failure[] };
}

async function upsertClasses(c: Ctx, items: ResourceMap["classes"][]) {
  const locs = await lookup(c.tx, "locations", c.org, c.source, items.map((i) => i.locationExternalId));
  const rooms = await lookup(c.tx, "rooms", c.org, c.source, items.map((i) => i.roomExternalId).filter((x): x is string => Boolean(x)));
  const failed: Failure[] = [];
  const stored: string[] = [];
  for (const k of items) {
    const loc = locs.get(k.locationExternalId);
    if (!loc) { failed.push({ externalId: k.externalId, reason: "location_not_synced" }); continue; }
    let typeId: string | null = null;
    const typeExt = k.classTypeExternalId ?? (k.classTypeName ? `name:${slugify(k.classTypeName)}` : null);
    if (typeExt) {
      const r = await c.tx.query<{ id: string }>(
        `insert into class_types (organization_id, source, external_id, name) values ($1,$2,$3,$4)
         on conflict (organization_id, source, external_id) do update set name = excluded.name returning id`, [c.org, c.source, typeExt, k.classTypeName ?? typeExt]);
      typeId = r.rows[0].id;
    }
    let instrId: string | null = null;
    const instrExt = k.instructorExternalId ?? (k.instructorName ? `name:${slugify(k.instructorName)}` : null);
    if (instrExt) {
      const r = await c.tx.query<{ id: string }>(
        `insert into instructors (organization_id, source, external_id, name) values ($1,$2,$3,$4)
         on conflict (organization_id, source, external_id) do update set name = excluded.name returning id`, [c.org, c.source, instrExt, k.instructorName ?? instrExt]);
      instrId = r.rows[0].id;
    }
    const bookable = Math.min(k.bookableCapacity ?? k.capacity, k.capacity);
    await c.tx.query(
      `insert into classes (organization_id, source, external_id, location_id, room_id, class_type_id, instructor_id, starts_at, ends_at,
                            capacity, bookable_capacity, status, booking_url, waitlist_count)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       on conflict (organization_id, source, external_id) do update set location_id = excluded.location_id, room_id = excluded.room_id,
         class_type_id = excluded.class_type_id, instructor_id = excluded.instructor_id, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
         capacity = excluded.capacity, bookable_capacity = excluded.bookable_capacity, status = excluded.status,
         booking_url = excluded.booking_url, waitlist_count = excluded.waitlist_count`,
      [c.org, c.source, k.externalId, loc, k.roomExternalId ? rooms.get(k.roomExternalId) ?? null : null, typeId, instrId, k.startsAt.toISOString(),
        k.endsAt.toISOString(), k.capacity, bookable, k.status, httpsOrNull(k.bookingUrl), k.waitlistCount ?? 0]);
    stored.push(k.externalId);
  }
  return { stored, failed };
}

async function upsertReservations(c: Ctx, items: ResourceMap["reservations"][]) {
  const classes = new Map<string, { id: string; location_id: string }>();
  const cr = await c.tx.query<{ id: string; external_id: string; location_id: string }>(
    "select id, external_id, location_id from classes where organization_id = $1 and source = $2 and external_id = any($3::text[])",
    [c.org, c.source, [...new Set(items.map((i) => i.classExternalId))]]);
  for (const r of cr.rows) classes.set(r.external_id, r);
  const members = await lookup(c.tx, "members", c.org, c.source, items.map((i) => i.clientExternalId));
  const failed: Failure[] = [];
  const stored: string[] = [];

  for (const r of items) {
    const cls = classes.get(r.classExternalId);
    const member = members.get(r.clientExternalId);
    if (!cls) { failed.push({ externalId: r.externalId, reason: "class_not_synced" }); continue; }
    if (!member) { failed.push({ externalId: r.externalId, reason: "client_not_synced" }); continue; }

    // A (class, member) pair has ONE reservation row. If the source issued a new reservation id for a
    // re-booking, the newest record replaces the old row instead of violating the unique constraint.
    const existing = await c.tx.query<{ id: string; external_id: string }>("select id, external_id from reservations where class_id = $1 and member_id = $2", [cls.id, member]);
    let reservationId: string;
    const vals = [r.status, r.bookedAt.toISOString(), r.canceledAt?.toISOString() ?? null, r.channel ?? "unknown", r.paymentType ?? "unknown"];
    if (existing.rows[0] && existing.rows[0].external_id !== r.externalId) {
      await c.tx.query(
        `update reservations set external_id = $2, status = $3, booked_at = $4, canceled_at = $5, booking_channel = $6, payment_type = $7 where id = $1`,
        [existing.rows[0].id, r.externalId, ...vals]);
      reservationId = existing.rows[0].id;
    } else {
      const ins = await c.tx.query<{ id: string }>(
        `insert into reservations (organization_id, source, external_id, class_id, member_id, location_id, status, booked_at, canceled_at, booking_channel, payment_type)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         on conflict (organization_id, source, external_id) do update set status = excluded.status, booked_at = excluded.booked_at,
           canceled_at = excluded.canceled_at, booking_channel = excluded.booking_channel, payment_type = excluded.payment_type returning id`,
        [c.org, c.source, r.externalId, cls.id, member, cls.location_id, ...vals]);
      reservationId = ins.rows[0].id;
    }
    if (r.attendance) {
      await c.tx.query(
        `insert into attendance_events (organization_id, source, external_id, reservation_id, class_id, member_id, location_id, status, occurred_at, verified)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict (organization_id, source, external_id) do update set status = excluded.status, occurred_at = excluded.occurred_at,
           verified = excluded.verified, reservation_id = excluded.reservation_id`,
        [c.org, c.source, `att:${r.externalId}`, reservationId, cls.id, member, cls.location_id, r.attendance.status, r.attendance.at.toISOString(), r.attendance.verified]);
    }
    stored.push(r.externalId);
  }
  return { stored, failed };
}

async function upsertPurchases(c: Ctx, items: ResourceMap["purchases"][]) {
  const members = await lookup(c.tx, "members", c.org, c.source, items.map((i) => i.clientExternalId).filter((x): x is string => Boolean(x)));
  const locs = await lookup(c.tx, "locations", c.org, c.source, items.map((i) => i.locationExternalId).filter((x): x is string => Boolean(x)));
  for (const p of items)
    await c.tx.query(
      `insert into purchase_records (organization_id, source, external_id, member_id, location_id, purchased_at, kind, description, amount_cents, refunded_cents, class_credits)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       on conflict (organization_id, source, external_id) do update set member_id = excluded.member_id, location_id = excluded.location_id,
         purchased_at = excluded.purchased_at, kind = excluded.kind, description = excluded.description, amount_cents = excluded.amount_cents,
         refunded_cents = excluded.refunded_cents, class_credits = excluded.class_credits`,
      [c.org, c.source, p.externalId, p.clientExternalId ? members.get(p.clientExternalId) ?? null : null, p.locationExternalId ? locs.get(p.locationExternalId) ?? null : null,
        p.purchasedAt.toISOString(), p.kind, p.description ?? null, p.amountCents, p.refundedCents ?? 0, p.classCredits ?? null]);
  return { stored: items.map((i) => i.externalId), failed: [] as Failure[] };
}

async function upsertMemberships(c: Ctx, items: ResourceMap["memberships"][], now: Date) {
  const members = await lookup(c.tx, "members", c.org, c.source, items.map((i) => i.clientExternalId));
  const failed: Failure[] = [];
  const stored: string[] = [];
  for (const m of items) {
    const member = members.get(m.clientExternalId);
    if (!member) { failed.push({ externalId: m.externalId, reason: "client_not_synced" }); continue; }
    await c.tx.query(
      `insert into membership_snapshots (organization_id, member_id, source, external_id, membership_type, plan_name, status, started_at, ends_at, credits_remaining, price_cents, as_of)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (organization_id, source, external_id) do update set member_id = excluded.member_id, membership_type = excluded.membership_type,
         plan_name = excluded.plan_name, status = excluded.status, started_at = excluded.started_at, ends_at = excluded.ends_at,
         credits_remaining = excluded.credits_remaining, price_cents = excluded.price_cents, as_of = excluded.as_of`,
      [c.org, member, c.source, m.externalId, m.type, m.planName ?? null, m.status, m.startedAt?.toISOString() ?? null, m.endsAt?.toISOString() ?? null,
        m.creditsRemaining ?? null, m.priceCents ?? null, now.toISOString()]);
    stored.push(m.externalId);
  }
  return { stored, failed };
}

const UPSERT: { [R in Resource]: (c: Ctx, items: ResourceMap[R][], now: Date) => Promise<{ stored: string[]; failed: Failure[] }> } = {
  locations: upsertLocations, rooms: upsertRooms, clients: upsertClients, classes: upsertClasses,
  reservations: upsertReservations, purchases: upsertPurchases, memberships: upsertMemberships,
};

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

async function recordFailures(tx: Queryable, org: string, source: string, resource: Resource, failures: Failure[], rejected: string[]) {
  for (const f of failures)
    await tx.query(
      `insert into failed_events (organization_id, source, event_type, payload, error) values ($1,$2,$3,$4::jsonb,$5)`,
      [org, source, `sync_${resource}`, JSON.stringify({ external_id: f.externalId }), f.reason]);
  // Rejected-at-normalisation records carry no identifiers (we never store raw source data here).
  for (const reason of rejected.slice(0, 20))
    await tx.query(
      `insert into failed_events (organization_id, source, event_type, payload, error) values ($1,$2,$3,'{}'::jsonb,$4)`,
      [org, source, `sync_${resource}`, reason.slice(0, 300)]);
}

/** Marks earlier failures as resolved once the same record is stored successfully. */
async function resolveFailures(tx: Queryable, org: string, source: string, resource: Resource, storedIds: string[]) {
  if (storedIds.length === 0) return;
  await tx.query(
    `update failed_events set status = 'resolved', resolved_at = now()
      where organization_id = $1 and source = $2 and event_type = $3 and status = 'pending' and payload->>'external_id' = any($4::text[])`,
    [org, source, `sync_${resource}`, storedIds]);
}

async function loadCheckpoint(q: Queryable, org: string, connectionId: string, resource: string) {
  const { rows } = await q.query<{ cursor: string | null; last_synced_at: Date | null }>(
    "select cursor, last_synced_at from sync_checkpoints where organization_id = $1 and connection_id = $2 and resource = $3", [org, connectionId, resource]);
  return rows[0] ?? { cursor: null, last_synced_at: null };
}

async function saveCheckpoint(q: Queryable, org: string, connectionId: string, resource: string, cursor: string | null, syncedAt: Date | null) {
  await q.query(
    `insert into sync_checkpoints (organization_id, connection_id, resource, cursor, last_synced_at) values ($1,$2,$3,$4,$5)
     on conflict (organization_id, connection_id, resource) do update set cursor = excluded.cursor,
       last_synced_at = coalesce(excluded.last_synced_at, sync_checkpoints.last_synced_at), updated_at = now()`,
    [org, connectionId, resource, cursor, syncedAt?.toISOString() ?? null]);
}

export async function syncResource(db: Database, req: SyncRequest): Promise<SyncStats> {
  const now = req.now ?? new Date();
  const correlationId = req.correlationId ?? randomUUID();
  const { organizationId: org, provider, resource } = req;
  const source = provider.source;
  const log = logger.child({ org, resource, source, correlation: correlationId });

  const cap = provider.capabilities().resources[resource];
  const job = await db.query<{ id: string }>(
    `insert into sync_jobs (organization_id, connection_id, job_type, status, correlation_id, started_at) values ($1,$2,$3,'running',$4,$5) returning id`,
    [org, req.connectionId, `sync_${resource}`, correlationId, now.toISOString()]);
  const syncJobId = job.rows[0].id;
  const stats: SyncStats = { resource, syncJobId, pages: 0, fetched: 0, upserted: 0, rejected: 0, complete: false, cursor: null };

  const finish = async (status: "succeeded" | "failed", error?: string) =>
    db.query("update sync_jobs set status = $2, finished_at = now(), stats = $3::jsonb, error = $4 where id = $1",
      [syncJobId, status, JSON.stringify({ ...stats }), error?.slice(0, 500) ?? null]);

  if (cap.support === "unsupported") {
    stats.skipped = cap.note;
    stats.complete = true;
    await finish("succeeded");
    return stats;
  }

  try {
    // Per-class resources iterate the classes in the window (or the explicitly requested ones).
    const scopes: (string | undefined)[] = cap.scope === "per_class"
      ? req.classExternalIds ?? (await db.query<{ external_id: string }>(
          `select external_id from classes where organization_id = $1 and source = $2 and status <> 'canceled'
              and ($3::timestamptz is null or starts_at >= $3) and ($4::timestamptz is null or starts_at < $4) order by starts_at`,
          [org, source, req.from?.toISOString() ?? null, req.to?.toISOString() ?? null])).rows.map((r) => r.external_id)
      : [undefined];

    const perScopeBudget = req.maxPages ?? 50;
    let pagesUsed = 0;
    for (const classExternalId of scopes) {
      const ckptKey = classExternalId ? `${resource}:${classExternalId}` : resource;
      const ckpt = await loadCheckpoint(db, org, req.connectionId, ckptKey);
      let cursor = req.fresh ? null : ckpt.cursor;
      for (;;) {
        if (pagesUsed >= perScopeBudget) { stats.cursor = cursor; await finish("succeeded"); return stats; } // budget spent: resumable, NOT complete
        const page = await provider.list(resource, { cursor, limit: req.pageSize, from: req.from, to: req.to, since: req.since ?? ckpt.last_synced_at ?? undefined, classExternalId });
        pagesUsed++;
        stats.pages++;
        stats.fetched += page.items.length;
        const rejected = page.rejected ?? [];
        stats.rejected += rejected.length;

        await db.transaction(async (tx) => {
          const res = await (UPSERT[resource] as (c: Ctx, items: unknown[], now: Date) => Promise<{ stored: string[]; failed: Failure[] }>)({ tx, org, source }, page.items, now);
          stats.upserted += res.stored.length;
          stats.rejected += res.failed.length;
          await recordFailures(tx, org, source, resource, res.failed, rejected);
          await resolveFailures(tx, org, source, resource, res.stored);
          await saveCheckpoint(tx, org, req.connectionId, ckptKey, page.nextCursor, page.nextCursor ? null : now);
        });
        cursor = page.nextCursor;
        if (!cursor) break;
      }
    }
    stats.complete = true;
    stats.cursor = null;
    await finish("succeeded");
    await db.query(
      `update integration_connections set last_health_at = now(), health = $2::jsonb, status = case when mode = 'mock' then 'demo' else 'connected' end where id = $1`,
      [req.connectionId, JSON.stringify({ ok: true, last_sync_resource: resource, rejected: stats.rejected })]);
    log.info("sync complete", { pages: stats.pages, fetched: stats.fetched, upserted: stats.upserted, rejected: stats.rejected });
    return stats;
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    await finish("failed", message);
    const hard = err instanceof ProviderError && !err.retryable && !(err instanceof UnsupportedCapabilityError);
    await db.query(
      `update integration_connections set last_health_at = now(), health = $2::jsonb, status = case when $3::boolean then 'error' else status end where id = $1`,
      [req.connectionId, JSON.stringify({ ok: false, error: message.slice(0, 200) }), hard]);
    log.warn("sync failed", { error: message, retryable: err instanceof ProviderError ? err.retryable : true, pages: stats.pages });
    throw err;
  }
}

export interface SyncPlanOptions {
  organizationId: string;
  connectionId: string;
  provider: StudioProvider;
  /** Historical window for the initial import. */
  lookbackDays?: number;
  lookaheadDays?: number;
  resources?: Resource[];
  maxPagesPerResource?: number;
  now?: Date;
}

/** Dependency order: parents before children so foreign references resolve. */
export const SYNC_ORDER: Resource[] = ["locations", "rooms", "clients", "classes", "reservations", "memberships", "purchases"];

export async function runSync(db: Database, o: SyncPlanOptions): Promise<{ results: SyncStats[]; incomplete: boolean; failedResources: { resource: Resource; error: string }[] }> {
  const now = o.now ?? new Date();
  const results: SyncStats[] = [];
  const failedResources: { resource: Resource; error: string }[] = [];
  for (const resource of SYNC_ORDER.filter((r) => !o.resources || o.resources.includes(r))) {
    try {
      results.push(await syncResource(db, {
        organizationId: o.organizationId, connectionId: o.connectionId, provider: o.provider, resource, now,
        from: addDays(now, -(o.lookbackDays ?? 90)), to: addDays(now, o.lookaheadDays ?? 21), maxPages: o.maxPagesPerResource,
      }));
    } catch (e) {
      failedResources.push({ resource, error: e instanceof Error ? e.message : "failed" });
    }
  }
  return { results, incomplete: results.some((r) => !r.complete) || failedResources.length > 0, failedResources };
}
