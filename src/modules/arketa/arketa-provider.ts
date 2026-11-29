import { HttpClient, type HttpClientOptions } from "./http";
import { InvalidResponseError, UnsupportedCapabilityError } from "./errors";
import { assertMappingComplete, extractItems, getPath, missingFields, NORMALIZERS, type StudioMapping } from "./mapping";
import type {
  ListOptions, Page, ProviderCapabilities, Resource, ResourceCapability, ResourceMap, StudioProvider,
} from "./types";

/**
 * Arketa Partner API adapter. READ-ONLY.
 *
 * WHAT IS VERIFIED (taken from the product specification, not from Arketa's OpenAPI document,
 * which could not be retrieved while building this):
 *   - base URL  https://us-central1-sutra-prod.cloudfunctions.net/partnerApi/v0
 *   - auth      `Authorization: Bearer <API key>`
 *   - route     GET {base}/{partnerId}/classes?limit=<n>
 *   - limit     documented ceiling of 25 requests/second (we stay well below)
 *   - Arketa has NO sandbox: only read-only requests are ever issued.
 *
 * WHAT IS NOT VERIFIED and therefore NOT hard-coded: every other route, the response shape, field
 * names, status vocabularies, pagination parameters, attendance/check-in fields, membership and
 * referral data. Each must be supplied through `endpoints`, `mapping` and `pagination` after an
 * authorised person reads the official spec (or runs `probe()`); until then the affected
 * resource throws UnsupportedCapabilityError / UnverifiedMappingError rather than guessing.
 */
export const ARKETA_DEFAULT_BASE_URL = "https://us-central1-sutra-prod.cloudfunctions.net/partnerApi/v0";

export interface PaginationConfig {
  limitParam: string;
  defaultLimit: number;
  /** Query parameter carrying the cursor. Unset => the source is read as a single page. */
  cursorParam?: string;
  /** Dot path in the response to the next cursor (null/absent => last page). */
  nextCursorPath?: string;
}

export interface ArketaConfig {
  baseUrl?: string;
  partnerId: string;
  apiKey: string;
  /** Route per resource, relative to /{partnerId}/. Only `classes` has a spec-verified default. */
  endpoints?: Partial<Record<Resource, string>>;
  /** Resources the source lists per class. Endpoint must contain the `{classId}` placeholder. */
  perClass?: Partial<Record<Resource, boolean>>;
  mapping?: StudioMapping;
  pagination?: PaginationConfig;
  /** Optional query parameter names the source understands for time windows / incremental sync. */
  queryParams?: Partial<Record<Resource, { from?: string; to?: string; since?: string }>>;
  http?: Partial<Pick<HttpClientOptions, "fetchImpl" | "maxRetries" | "requestsPerSecond" | "timeoutMs" | "sleep" | "random" | "baseBackoffMs">>;
}

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const SAFE_ROUTE = /^[A-Za-z0-9_/{}-]+$/;

/** The only endpoint confirmed by the product specification. */
export const VERIFIED_ENDPOINTS: Partial<Record<Resource, string>> = { classes: "classes" };

export class ArketaStudioProvider implements StudioProvider {
  readonly source = "arketa" as const;
  readonly name = "Arketa Partner API";
  readonly mode = "live" as const;
  private readonly http: HttpClient;
  private readonly cfg: Required<Pick<ArketaConfig, "pagination">> & ArketaConfig;

  constructor(cfg: ArketaConfig) {
    if (!SAFE_ID.test(cfg.partnerId)) throw new Error("Invalid Arketa partner ID");
    if (!cfg.apiKey) throw new Error("Arketa API key is required");
    for (const route of Object.values(cfg.endpoints ?? {})) if (!SAFE_ROUTE.test(route)) throw new Error("Invalid Arketa endpoint path");
    const baseUrl = cfg.baseUrl ?? ARKETA_DEFAULT_BASE_URL;
    if (!/^https:\/\//.test(baseUrl)) throw new Error("Arketa base URL must use https");
    this.cfg = { ...cfg, pagination: cfg.pagination ?? { limitParam: "limit", defaultLimit: 50 } };
    this.http = new HttpClient({
      baseUrl, headers: { Authorization: `Bearer ${cfg.apiKey}` },
      requestsPerSecond: 10, // conservative: documented ceiling is 25/s
      ...cfg.http,
    });
  }

  private endpoint(resource: Resource): string | undefined {
    return this.cfg.endpoints?.[resource] ?? VERIFIED_ENDPOINTS[resource];
  }

  capabilities(): ProviderCapabilities {
    const cap = (r: Resource): ResourceCapability => {
      const ep = this.endpoint(r);
      if (!ep) return { support: "unsupported", note: "No verified endpoint. Add the route from the official OpenAPI spec to enable." };
      const missing = missingFields(r, this.cfg.mapping?.[r]);
      if (missing.length) return { support: "unverified", note: `Endpoint known but field mapping incomplete (missing: ${missing.join(", ")}).` };
      return { support: r in VERIFIED_ENDPOINTS && !this.cfg.endpoints?.[r] ? "verified" : "unverified", scope: this.cfg.perClass?.[r] ? "per_class" : "global", note: "Mapping configured by an administrator; compare imported results with Arketa reports before relying on it." };
    };
    const resources = Object.fromEntries((["locations", "rooms", "classes", "reservations", "clients", "purchases", "memberships"] as Resource[]).map((r) => [r, cap(r)])) as Record<Resource, ResourceCapability>;
    const hasAttendance = Boolean(this.cfg.mapping?.reservations?.fields.attendanceStatus);
    return {
      resources,
      attendance: hasAttendance
        ? { support: "unverified", note: "Attendance field mapped by an administrator; validate against Arketa's attendance report." }
        : { support: "unsupported", note: "No attendance/check-in field mapped. Use an authorised Arketa attendance report export (CSV) until verified." },
      referrals: { support: "unsupported", note: "Referral data availability is unverified." },
    };
  }

  async list<R extends Resource>(resource: R, opts: ListOptions): Promise<Page<ResourceMap[R]>> {
    const endpoint = this.endpoint(resource);
    if (!endpoint) throw new UnsupportedCapabilityError(resource, "no verified endpoint is configured");
    const mapping = assertMappingComplete(resource, this.cfg.mapping?.[resource]);
    let route = endpoint;
    if (this.cfg.perClass?.[resource]) {
      if (!opts.classExternalId || !SAFE_ID.test(opts.classExternalId)) throw new UnsupportedCapabilityError(resource, "this resource is listed per class: a class id is required");
      route = endpoint.replace("{classId}", opts.classExternalId);
    }
    const p = this.cfg.pagination;
    const qp: { from?: string; to?: string; since?: string } = this.cfg.queryParams?.[resource] ?? {};
    const res = await this.http.get(`${this.cfg.partnerId}/${route}`, {
      [p.limitParam]: opts.limit ?? p.defaultLimit,
      ...(p.cursorParam && opts.cursor ? { [p.cursorParam]: opts.cursor } : {}),
      ...(qp.from && opts.from ? { [qp.from]: opts.from.toISOString() } : {}),
      ...(qp.to && opts.to ? { [qp.to]: opts.to.toISOString() } : {}),
      ...(qp.since && opts.since ? { [qp.since]: opts.since.toISOString() } : {}),
    });

    const raw = extractItems(res.json, mapping.itemsPath);
    const normalise = NORMALIZERS[resource] as (r: unknown, m: typeof mapping) => ResourceMap[R];
    const items: ResourceMap[R][] = [];
    const rejected: string[] = [];
    for (const r of raw) {
      try {
        items.push(normalise(r, mapping));
      } catch (e) {
        rejected.push(e instanceof Error ? e.message : "invalid record");
      }
    }
    // Reject the page only if EVERY record was unusable (a schema change): partial failures are surfaced by the sync engine.
    if (raw.length > 0 && items.length === 0) throw new InvalidResponseError(`no usable records in the response (${rejected[0]})`);

    let nextCursor: string | null = null;
    if (p.cursorParam && p.nextCursorPath) {
      const c = getPath(res.json, p.nextCursorPath);
      nextCursor = typeof c === "string" || typeof c === "number" ? String(c) : null;
    }
    return { items, nextCursor, rejected };
  }

  /**
   * Activation helper: one `classes?limit=1` request that reports ONLY key names (never values,
   * so no member data is exposed) to let an administrator discover the real field names.
   */
  async probe(resource: Resource = "classes"): Promise<{ status: number; topLevelKeys: string[]; arrayPaths: string[]; itemKeys: string[] }> {
    const endpoint = this.endpoint(resource);
    if (!endpoint) throw new UnsupportedCapabilityError(resource, "no endpoint configured to probe");
    const res = await this.http.get(`${this.cfg.partnerId}/${endpoint}`, { [this.cfg.pagination.limitParam]: 1 });
    const json = res.json;
    const top = Array.isArray(json) ? [] : json && typeof json === "object" ? Object.keys(json) : [];
    const arrayPaths = Array.isArray(json) ? [""] : top.filter((k) => Array.isArray((json as Record<string, unknown>)[k]));
    const first = Array.isArray(json) ? json[0] : arrayPaths.length ? ((json as Record<string, unknown[]>)[arrayPaths[0]] ?? [])[0] : undefined;
    return { status: res.status, topLevelKeys: top, arrayPaths, itemKeys: first && typeof first === "object" ? Object.keys(first) : [] };
  }
}
