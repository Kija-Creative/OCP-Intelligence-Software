import { InvalidResponseError, UnverifiedMappingError } from "./errors";
import type { Resource, ResourceMap, StudioAttendance } from "./types";

/**
 * Declarative field mapping from a studio system's raw records to the normalised model.
 *
 * WHY THIS EXISTS: the official Arketa OpenAPI specification could not be retrieved while this
 * code was written, so no response field name is hard-coded. An authorised administrator maps
 * each field after reading the spec (or after `probe()` shows the real keys). Anything required
 * and unmapped makes the sync REFUSE to run (UnverifiedMappingError) instead of guessing.
 */
export type Transform =
  | { type: "string" }
  | { type: "number" }
  | { type: "boolean" }
  | { type: "iso_date" }
  | { type: "epoch_seconds" }
  | { type: "epoch_ms" }
  /** Value is already integer cents. */
  | { type: "cents" }
  | { type: "dollars_to_cents" }
  /** Explicit table: raw source value -> normalised value. Unlisted values use `default` or are rejected. */
  | { type: "enum"; values: Record<string, string>; default?: string };

export interface FieldSpec {
  /** Dot path into the raw record, e.g. "location.id" or "capacity". */
  path: string;
  transform?: Transform;
}

export interface ResourceMapping {
  /** Where the array of records lives in the response ("" or undefined = the response itself is the array). */
  itemsPath?: string;
  fields: Record<string, FieldSpec | undefined>;
  /** Fixed values for fields the source cannot supply (e.g. attendanceVerified). */
  constants?: Record<string, string | number | boolean>;
}

export type StudioMapping = Partial<Record<Resource, ResourceMapping>>;

/** Required normalised fields per resource (everything else is optional). */
export const REQUIRED_FIELDS: Record<Resource, string[]> = {
  locations: ["externalId", "name"],
  rooms: ["externalId", "locationExternalId", "name"],
  classes: ["externalId", "locationExternalId", "startsAt", "endsAt", "capacity", "status"],
  reservations: ["externalId", "classExternalId", "clientExternalId", "status", "bookedAt"],
  clients: ["externalId", "firstName"],
  purchases: ["externalId", "purchasedAt", "kind", "amountCents"],
  memberships: ["externalId", "clientExternalId", "type", "status"],
};

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** Safe dot-path lookup (rejects prototype-polluting segments). */
export function getPath(obj: unknown, path: string): unknown {
  if (path === "") return obj;
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (FORBIDDEN.has(seg)) return undefined;
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function missingFields(resource: Resource, mapping: ResourceMapping | undefined): string[] {
  if (!mapping) return REQUIRED_FIELDS[resource];
  return REQUIRED_FIELDS[resource].filter((f) => !mapping.fields[f] && mapping.constants?.[f] === undefined);
}

/** Throws UnverifiedMappingError listing every required field without a configured source. */
export function assertMappingComplete(resource: Resource, mapping: ResourceMapping | undefined): ResourceMapping {
  const missing = missingFields(resource, mapping);
  if (missing.length) throw new UnverifiedMappingError(resource, missing);
  return mapping as ResourceMapping;
}

function applyTransform(value: unknown, t: Transform | undefined, field: string): unknown {
  if (value === undefined || value === null || value === "") return undefined;
  const bad = (why: string) => new InvalidResponseError(`field "${field}" ${why}`);
  switch (t?.type ?? "string") {
    case "string": return String(value);
    case "number": {
      const n = Number(value);
      if (!Number.isFinite(n)) throw bad("is not a number");
      return n;
    }
    case "boolean": {
      if (typeof value === "boolean") return value;
      if (value === "true" || value === 1 || value === "1") return true;
      if (value === "false" || value === 0 || value === "0") return false;
      throw bad("is not a boolean");
    }
    case "iso_date": {
      const d = new Date(String(value));
      if (Number.isNaN(d.getTime())) throw bad("is not a valid ISO date");
      return d;
    }
    case "epoch_seconds": {
      const n = Number(value);
      if (!Number.isFinite(n)) throw bad("is not an epoch timestamp");
      return new Date(n * 1000);
    }
    case "epoch_ms": {
      const n = Number(value);
      if (!Number.isFinite(n)) throw bad("is not an epoch timestamp");
      return new Date(n);
    }
    case "cents": {
      const n = Number(value);
      if (!Number.isInteger(n)) throw bad("is not integer cents");
      return n;
    }
    case "dollars_to_cents": {
      const n = Number(value);
      if (!Number.isFinite(n)) throw bad("is not a dollar amount");
      return Math.round(n * 100);
    }
    case "enum": {
      const e = t as Extract<Transform, { type: "enum" }>;
      const v = e.values[String(value)] ?? e.default;
      if (v === undefined) throw bad(`has unmapped value "${String(value).slice(0, 40)}"`);
      return v;
    }
  }
}

/** Extracts one normalised field value from a raw record using the mapping (or its constant). */
function field(raw: unknown, m: ResourceMapping, name: string): unknown {
  const spec = m.fields[name];
  if (!spec) return m.constants?.[name];
  return applyTransform(getPath(raw, spec.path), spec.transform, name);
}

const need = (v: unknown, name: string) => {
  if (v === undefined) throw new InvalidResponseError(`required field "${name}" is missing in a record`);
  return v;
};

type Normalizer<R extends Resource> = (raw: unknown, m: ResourceMapping) => ResourceMap[R];

/** Normalisers: pure, validating, one per resource. Required fields throw when absent in a record. */
export const NORMALIZERS: { [R in Resource]: Normalizer<R> } = {
  locations: (raw, m) => ({
    externalId: need(field(raw, m, "externalId"), "externalId") as string,
    name: need(field(raw, m, "name"), "name") as string,
    timezone: field(raw, m, "timezone") as string | undefined,
  }),
  rooms: (raw, m) => ({
    externalId: need(field(raw, m, "externalId"), "externalId") as string,
    locationExternalId: need(field(raw, m, "locationExternalId"), "locationExternalId") as string,
    name: need(field(raw, m, "name"), "name") as string,
    capacity: field(raw, m, "capacity") as number | undefined,
  }),
  classes: (raw, m) => {
    const capacity = need(field(raw, m, "capacity"), "capacity") as number;
    const bookable = field(raw, m, "bookableCapacity") as number | undefined;
    const startsAt = need(field(raw, m, "startsAt"), "startsAt") as Date;
    const endsAt = need(field(raw, m, "endsAt"), "endsAt") as Date;
    if (endsAt <= startsAt) throw new InvalidResponseError("a class ends before it starts");
    if (!Number.isInteger(capacity) || capacity < 0) throw new InvalidResponseError("a class has an invalid capacity");
    return {
      externalId: need(field(raw, m, "externalId"), "externalId") as string,
      locationExternalId: need(field(raw, m, "locationExternalId"), "locationExternalId") as string,
      roomExternalId: field(raw, m, "roomExternalId") as string | undefined,
      classTypeExternalId: field(raw, m, "classTypeExternalId") as string | undefined,
      classTypeName: field(raw, m, "classTypeName") as string | undefined,
      instructorExternalId: field(raw, m, "instructorExternalId") as string | undefined,
      instructorName: field(raw, m, "instructorName") as string | undefined,
      startsAt, endsAt, capacity,
      bookableCapacity: bookable === undefined ? undefined : Math.min(bookable, capacity),
      status: need(field(raw, m, "status"), "status") as "scheduled" | "canceled" | "completed",
      bookingUrl: (field(raw, m, "bookingUrl") as string | undefined) ?? null,
      waitlistCount: field(raw, m, "waitlistCount") as number | undefined,
    };
  },
  clients: (raw, m) => ({
    externalId: need(field(raw, m, "externalId"), "externalId") as string,
    firstName: need(field(raw, m, "firstName"), "firstName") as string,
    lastName: field(raw, m, "lastName") as string | undefined,
    email: (field(raw, m, "email") as string | undefined)?.trim().toLowerCase() ?? null,
    phone: (field(raw, m, "phone") as string | undefined) ?? null,
    joinedAt: field(raw, m, "joinedAt") as Date | undefined,
    preferredLocationExternalId: field(raw, m, "preferredLocationExternalId") as string | undefined,
  }),
  reservations: (raw, m) => {
    const status = field(raw, m, "attendanceStatus") as string | undefined;
    let attendance: StudioAttendance | null = null;
    if (status === "checked_in" || status === "no_show") {
      const at = (field(raw, m, "attendanceAt") as Date | undefined) ?? (need(field(raw, m, "bookedAt"), "bookedAt") as Date);
      // `verified` is TRUE only when the source (or an explicit administrator constant) says so.
      attendance = { status, at, verified: (field(raw, m, "attendanceVerified") as boolean | undefined) ?? false };
    }
    return {
      externalId: need(field(raw, m, "externalId"), "externalId") as string,
      classExternalId: need(field(raw, m, "classExternalId"), "classExternalId") as string,
      clientExternalId: need(field(raw, m, "clientExternalId"), "clientExternalId") as string,
      status: need(field(raw, m, "status"), "status") as StudioReservationStatus,
      bookedAt: need(field(raw, m, "bookedAt"), "bookedAt") as Date,
      canceledAt: field(raw, m, "canceledAt") as Date | undefined,
      channel: field(raw, m, "channel") as string | undefined,
      paymentType: (field(raw, m, "paymentType") as ResourceMap["reservations"]["paymentType"]) ?? "unknown",
      attendance,
    };
  },
  purchases: (raw, m) => ({
    externalId: need(field(raw, m, "externalId"), "externalId") as string,
    clientExternalId: field(raw, m, "clientExternalId") as string | undefined,
    locationExternalId: field(raw, m, "locationExternalId") as string | undefined,
    purchasedAt: need(field(raw, m, "purchasedAt"), "purchasedAt") as Date,
    kind: need(field(raw, m, "kind"), "kind") as ResourceMap["purchases"]["kind"],
    description: field(raw, m, "description") as string | undefined,
    amountCents: need(field(raw, m, "amountCents"), "amountCents") as number,
    refundedCents: field(raw, m, "refundedCents") as number | undefined,
    classCredits: field(raw, m, "classCredits") as number | undefined,
  }),
  memberships: (raw, m) => ({
    externalId: need(field(raw, m, "externalId"), "externalId") as string,
    clientExternalId: need(field(raw, m, "clientExternalId"), "clientExternalId") as string,
    type: need(field(raw, m, "type"), "type") as ResourceMap["memberships"]["type"],
    planName: field(raw, m, "planName") as string | undefined,
    status: need(field(raw, m, "status"), "status") as ResourceMap["memberships"]["status"],
    startedAt: field(raw, m, "startedAt") as Date | undefined,
    endsAt: field(raw, m, "endsAt") as Date | undefined,
    creditsRemaining: field(raw, m, "creditsRemaining") as number | undefined,
    priceCents: field(raw, m, "priceCents") as number | undefined,
  }),
};

type StudioReservationStatus = ResourceMap["reservations"]["status"];

/** Extracts the records array from a response according to the mapping's itemsPath. */
export function extractItems(json: unknown, itemsPath: string | undefined): unknown[] {
  const node = itemsPath ? getPath(json, itemsPath) : json;
  if (!Array.isArray(node)) {
    throw new InvalidResponseError(
      itemsPath ? `expected an array at "${itemsPath}"` : "expected the response to be an array (set itemsPath in the mapping)",
    );
  }
  return node;
}

export const ENUM_VALUES = {
  classStatus: ["scheduled", "canceled", "completed"],
  reservationStatus: ["confirmed", "canceled", "late_canceled", "waitlisted"],
  attendanceStatus: ["checked_in", "no_show"],
  purchaseKind: ["drop_in", "class_pack", "intro_offer", "membership", "retail", "gift_card", "other"],
  membershipType: ["unlimited", "class_pack", "intro_offer", "drop_in", "none", "other"],
  membershipStatus: ["active", "frozen", "canceled", "expired", "none"],
} as const;

/**
 * Canonical mapping for OUR OWN documented CSV templates (headers = normalised field names).
 * This is not a claim about Arketa's schema: it is the format this product defines for imports.
 */
export function canonicalCsvMapping(): StudioMapping {
  const f = (path: string, transform?: Transform): FieldSpec => ({ path, transform });
  const iso = { type: "iso_date" } as const;
  const num = { type: "number" } as const;
  const cents = { type: "cents" } as const;
  const e = (values: readonly string[]): Transform => ({ type: "enum", values: Object.fromEntries(values.map((v) => [v, v])) });
  return {
    locations: { fields: { externalId: f("external_id"), name: f("name"), timezone: f("timezone") } },
    rooms: { fields: { externalId: f("external_id"), locationExternalId: f("location_external_id"), name: f("name"), capacity: f("capacity", num) } },
    classes: { fields: {
      externalId: f("external_id"), locationExternalId: f("location_external_id"), roomExternalId: f("room_external_id"),
      classTypeExternalId: f("class_type_external_id"), classTypeName: f("class_type_name"), instructorExternalId: f("instructor_external_id"),
      instructorName: f("instructor_name"), startsAt: f("starts_at", iso), endsAt: f("ends_at", iso), capacity: f("capacity", num),
      bookableCapacity: f("bookable_capacity", num), status: f("status", e(ENUM_VALUES.classStatus)), bookingUrl: f("booking_url"), waitlistCount: f("waitlist_count", num),
    } },
    clients: { fields: {
      externalId: f("external_id"), firstName: f("first_name"), lastName: f("last_name"), email: f("email"), phone: f("phone"),
      joinedAt: f("joined_at", iso), preferredLocationExternalId: f("preferred_location_external_id"),
    } },
    reservations: { fields: {
      externalId: f("external_id"), classExternalId: f("class_external_id"), clientExternalId: f("client_external_id"),
      status: f("status", e(ENUM_VALUES.reservationStatus)), bookedAt: f("booked_at", iso), canceledAt: f("canceled_at", iso), channel: f("channel"),
      paymentType: f("payment_type", { type: "enum", values: { unlimited: "unlimited", class_pack: "class_pack", intro_offer: "intro_offer", drop_in: "drop_in", other: "other" }, default: "unknown" }),
      attendanceStatus: f("attendance_status", e(ENUM_VALUES.attendanceStatus)), attendanceAt: f("attendance_at", iso),
      attendanceVerified: f("attendance_verified", { type: "boolean" }),
    } },
    purchases: { fields: {
      externalId: f("external_id"), clientExternalId: f("client_external_id"), locationExternalId: f("location_external_id"), purchasedAt: f("purchased_at", iso),
      kind: f("kind", e(ENUM_VALUES.purchaseKind)), description: f("description"), amountCents: f("amount_cents", cents), refundedCents: f("refunded_cents", cents), classCredits: f("class_credits", num),
    } },
    memberships: { fields: {
      externalId: f("external_id"), clientExternalId: f("client_external_id"), type: f("type", e(ENUM_VALUES.membershipType)), planName: f("plan_name"),
      status: f("status", e(ENUM_VALUES.membershipStatus)), startedAt: f("started_at", iso), endsAt: f("ends_at", iso),
      creditsRemaining: f("credits_remaining", num), priceCents: f("price_cents", cents),
    } },
  };
}
