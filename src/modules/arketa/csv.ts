import { InvalidResponseError, UnsupportedCapabilityError } from "./errors";
import { assertMappingComplete, canonicalCsvMapping, NORMALIZERS, type StudioMapping } from "./mapping";
import type { ListOptions, Page, ProviderCapabilities, Resource, ResourceCapability, ResourceMap, StudioProvider } from "./types";

export const CSV_LIMITS = { maxBytes: 20 * 1024 * 1024, maxRows: 200_000 } as const;

/** RFC 4180 CSV parser: quoted fields, escaped quotes, CRLF/LF, BOM, embedded newlines. */
export function parseCsv(text: string): Record<string, string>[] {
  if (text.length > CSV_LIMITS.maxBytes) throw new InvalidResponseError("the CSV file is too large");
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
      if (rows.length > CSV_LIMITS.maxRows + 1) throw new InvalidResponseError("the CSV file has too many rows");
    } else field += c;
  }
  if (quoted) throw new InvalidResponseError("the CSV file has an unterminated quoted field");
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim());
  if (new Set(header).size !== header.length) throw new InvalidResponseError("the CSV header has duplicate column names");
  return rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

/**
 * Imports authorised exports (e.g. Arketa reporting exports) given in this product's documented
 * template format (docs/csv-formats.md) or any layout described by a custom header mapping.
 * Rows are validated by the same normalisers as API data; bad rows are reported, not dropped silently.
 */
export class CsvImportProvider implements StudioProvider {
  readonly source = "csv" as const;
  readonly name = "CSV import";
  readonly mode = "live" as const; // real data supplied by an authorised human, not fixtures
  private readonly parsed = new Map<Resource, Record<string, string>[]>();

  constructor(files: Partial<Record<Resource, string>>, private readonly mapping: StudioMapping = canonicalCsvMapping(), private readonly pageSize = 500) {
    for (const [r, text] of Object.entries(files) as [Resource, string][]) this.parsed.set(r, parseCsv(text));
  }

  capabilities(): ProviderCapabilities {
    const mk = (r: Resource): ResourceCapability => this.parsed.has(r)
      ? { support: "verified", note: "Imported from a supplied file; validated row by row." }
      : { support: "unsupported", note: "No file supplied for this resource." };
    const n = "Reported only if the attendance_status column is present in the reservations file.";
    return {
      resources: { locations: mk("locations"), rooms: mk("rooms"), classes: mk("classes"), reservations: mk("reservations"), clients: mk("clients"), purchases: mk("purchases"), memberships: mk("memberships") },
      attendance: { support: this.parsed.has("reservations") ? "verified" : "unsupported", note: n },
      referrals: { support: "unsupported", note: "Not part of the CSV templates." },
    };
  }

  async list<R extends Resource>(resource: R, opts: ListOptions): Promise<Page<ResourceMap[R]>> {
    const rows = this.parsed.get(resource);
    if (!rows) throw new UnsupportedCapabilityError(resource, "no CSV file was supplied");
    const mapping = assertMappingComplete(resource, this.mapping[resource]);
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const size = opts.limit ?? this.pageSize;
    const slice = rows.slice(start, start + size);
    const normalise = NORMALIZERS[resource] as (r: unknown, m: typeof mapping) => ResourceMap[R];
    const items: ResourceMap[R][] = [];
    const rejected: string[] = [];
    slice.forEach((r, i) => {
      try {
        items.push(normalise(r, mapping));
      } catch (e) {
        rejected.push(`row ${start + i + 2}: ${e instanceof Error ? e.message : "invalid"}`);
      }
    });
    return { items, nextCursor: start + size < rows.length ? String(start + size) : null, rejected };
  }
}
