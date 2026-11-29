import { ProviderError, UnsupportedCapabilityError } from "./errors";
import type { ListOptions, Page, ProviderCapabilities, Resource, ResourceCapability, ResourceMap, StudioProvider } from "./types";

type Data = { [R in Resource]?: ResourceMap[R][] };

/**
 * Fixture-backed provider for demonstration mode and tests. It NEVER contacts an external
 * system and always reports mode "mock": the UI labels everything it produces as mock.
 * It can inject faults to exercise the sync engine's recovery paths.
 */
export class MockStudioProvider implements StudioProvider {
  readonly source = "mock" as const;
  readonly name = "Mock studio (fixtures)";
  readonly mode = "mock" as const;
  /** Number of list() calls made, for assertions about paging/resumption. */
  calls = 0;
  /** Throw this error on the Nth call (1-based) to simulate outages. */
  failOnCall: { n: number; error: Error } | null = null;

  constructor(private data: Data, private pageSize = 50) {}

  setData(data: Data) {
    this.data = data;
  }

  capabilities(): ProviderCapabilities {
    const note = "Mock fixtures: demonstration only, not a live studio system.";
    const mk = (r: Resource): ResourceCapability => (this.data[r] ? { support: "verified", note } : { support: "unsupported", note: "No fixtures for this resource." });
    return {
      resources: { locations: mk("locations"), rooms: mk("rooms"), classes: mk("classes"), reservations: mk("reservations"), clients: mk("clients"), purchases: mk("purchases"), memberships: mk("memberships") },
      attendance: { support: "verified", note },
      referrals: { support: "unsupported", note },
    };
  }

  async list<R extends Resource>(resource: R, opts: ListOptions): Promise<Page<ResourceMap[R]>> {
    this.calls++;
    if (this.failOnCall && this.calls === this.failOnCall.n) {
      const e = this.failOnCall.error;
      this.failOnCall = null;
      throw e;
    }
    const all = this.data[resource] as ResourceMap[R][] | undefined;
    if (!all) throw new UnsupportedCapabilityError(resource, "the mock has no fixtures for it");
    const start = opts.cursor ? Number(opts.cursor) : 0;
    if (!Number.isInteger(start) || start < 0) throw new ProviderError("invalid cursor", false);
    const size = opts.limit ?? this.pageSize;
    const slice = all.slice(start, start + size);
    return { items: slice, nextCursor: start + size < all.length ? String(start + size) : null };
  }
}
