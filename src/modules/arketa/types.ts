/**
 * Provider-neutral studio domain model. Every studio source (Arketa API, CSV import,
 * mock fixtures) is normalised into these shapes; the sync engine only ever sees them.
 * External identifiers are opaque strings, stable per (organization, source).
 */
export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page, or null when the listing is complete. */
  nextCursor: string | null;
  /** Records the source returned that could not be normalised (reason only, never raw data). */
  rejected?: string[];
}

export interface PageRequest {
  cursor?: string | null;
  limit?: number;
}

export interface StudioLocation {
  externalId: string;
  name: string;
  timezone?: string;
}

export interface StudioRoom {
  externalId: string;
  locationExternalId: string;
  name: string;
  capacity?: number;
}

export interface StudioClass {
  externalId: string;
  locationExternalId: string;
  roomExternalId?: string;
  classTypeExternalId?: string;
  classTypeName?: string;
  instructorExternalId?: string;
  instructorName?: string;
  startsAt: Date;
  endsAt: Date;
  capacity: number;
  /** Spots offered online; defaults to capacity when the source does not distinguish. */
  bookableCapacity?: number;
  status: "scheduled" | "canceled" | "completed";
  /** Only a URL the source actually returned: never constructed. */
  bookingUrl?: string | null;
  waitlistCount?: number;
}

export interface StudioClient {
  externalId: string;
  firstName: string;
  lastName?: string;
  email?: string | null;
  phone?: string | null;
  joinedAt?: Date;
  preferredLocationExternalId?: string;
}

export interface StudioAttendance {
  status: "checked_in" | "no_show";
  at: Date;
  /** True only when the studio system itself recorded the check-in (never inferred). */
  verified: boolean;
}

export interface StudioReservation {
  externalId: string;
  classExternalId: string;
  clientExternalId: string;
  status: "confirmed" | "canceled" | "late_canceled" | "waitlisted";
  bookedAt: Date;
  canceledAt?: Date;
  channel?: string;
  paymentType?: "unlimited" | "class_pack" | "intro_offer" | "drop_in" | "other" | "unknown";
  attendance?: StudioAttendance | null;
}

export interface StudioPurchase {
  externalId: string;
  clientExternalId?: string;
  locationExternalId?: string;
  purchasedAt: Date;
  kind: "drop_in" | "class_pack" | "intro_offer" | "membership" | "retail" | "gift_card" | "other";
  description?: string;
  amountCents: number;
  refundedCents?: number;
  classCredits?: number;
}

export interface StudioMembership {
  externalId: string;
  clientExternalId: string;
  type: "unlimited" | "class_pack" | "intro_offer" | "drop_in" | "none" | "other";
  planName?: string;
  status: "active" | "frozen" | "canceled" | "expired" | "none";
  startedAt?: Date;
  endsAt?: Date;
  /** null/undefined = unknown or not applicable. */
  creditsRemaining?: number | null;
  priceCents?: number;
}

export type Resource = "locations" | "rooms" | "classes" | "reservations" | "clients" | "purchases" | "memberships";

export interface ResourceMap {
  locations: StudioLocation;
  rooms: StudioRoom;
  classes: StudioClass;
  reservations: StudioReservation;
  clients: StudioClient;
  purchases: StudioPurchase;
  memberships: StudioMembership;
}

export interface ListOptions extends PageRequest {
  /** Window for time-based resources (classes, reservations, purchases). */
  from?: Date;
  to?: Date;
  /** Only records changed since this instant, if the source supports it. */
  since?: Date;
  /** Required for resources whose scope is "per_class" (e.g. a class's reservations). */
  classExternalId?: string;
}

export type SupportLevel = "verified" | "unverified" | "unsupported";

export interface ResourceCapability {
  support: SupportLevel;
  /** "per_class": the source only lists this resource for ONE class at a time, so sync iterates classes. */
  scope?: "global" | "per_class";
  /** Human-readable explanation shown in the Integrations page (never hidden). */
  note: string;
}

export interface ProviderCapabilities {
  resources: Record<Resource, ResourceCapability>;
  /** Whether the source reports attendance / check-in status. */
  attendance: ResourceCapability;
  /** Whether the source reports referral information. */
  referrals: ResourceCapability;
}

export interface StudioProvider {
  /** Stored in the `source` column of every record this provider produces. */
  readonly source: "arketa" | "csv" | "mock";
  readonly name: string;
  /** "mock" never touches an external system. */
  readonly mode: "mock" | "live";
  capabilities(): ProviderCapabilities;
  list<R extends Resource>(resource: R, opts: ListOptions): Promise<Page<ResourceMap[R]>>;
}
