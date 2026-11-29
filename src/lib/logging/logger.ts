/**
 * Structured JSON logger with automatic redaction. Credentials, tokens and personal
 * contact data must never reach logs; callers log identifiers, not payloads.
 */
type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /(authorization|api[-_]?key|secret|token|password|passwd|private[-_]?key|certificate|cookie|credential|email|phone|first_?name|last_?name|address|body|subject)/i;

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    if (value instanceof Error) return { name: value.name, message: scrubString(value.message) };
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    }
    return out;
  }
  return typeof value === "string" ? scrubString(value) : value;
}

/** Removes bearer tokens and long opaque secrets that slipped into free text. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function scrubString(s: string): string {
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]")
    // UUIDs are identifiers we WANT in logs (correlation); other long opaque strings look like secrets.
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (UUID.test(m) ? m : "[redacted-token]"));
}

export interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export function createLogger(bindings: Record<string, unknown> = {}, sink: (line: string) => void = console.log): Logger {
  const min = order[(process.env.LOG_LEVEL as Level) ?? "info"] ?? order.info;
  const emit = (level: Level, msg: string, ctx?: Record<string, unknown>) => {
    if (order[level] < min) return;
    sink(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(redact({ ...bindings, ...ctx }) as object) }));
  };
  return {
    debug: (m, c) => emit("debug", m, c),
    info: (m, c) => emit("info", m, c),
    warn: (m, c) => emit("warn", m, c),
    error: (m, c) => emit("error", m, c),
    child: (b) => createLogger({ ...bindings, ...b }, sink),
  };
}

export const logger = createLogger();
