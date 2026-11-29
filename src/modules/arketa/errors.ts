/** Typed provider failures so the sync engine can decide: retry, checkpoint, fail loudly or stop. */
export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status?: number) {
    super(message);
    this.name = new.target.name;
  }
}

/** 401/403: credentials are wrong or revoked. Never retried: retrying could lock the key out. */
export class AuthenticationError extends ProviderError {
  constructor(status: number) {
    super(`The studio system rejected the credentials (HTTP ${status}). Check the API key and partner ID.`, false, status);
  }
}

export class RateLimitedError extends ProviderError {
  constructor(readonly retryAfterMs: number | null) {
    super("The studio system is rate limiting requests (HTTP 429) and retries were exhausted.", true, 429);
  }
}

export class ServerError extends ProviderError {
  constructor(status: number) {
    super(`The studio system returned a temporary error (HTTP ${status}).`, true, status);
  }
}

export class NetworkError extends ProviderError {
  constructor(cause: string) {
    super(`Could not reach the studio system: ${cause}`, true);
  }
}

export class ClientRequestError extends ProviderError {
  constructor(status: number) {
    super(`The studio system rejected the request (HTTP ${status}).`, false, status);
  }
}

/** Response was not JSON or did not have the shape the configured mapping expects. */
export class InvalidResponseError extends ProviderError {
  constructor(message: string) {
    super(`Unexpected response from the studio system: ${message}`, false);
  }
}

/** The source cannot provide this data (or it has not been verified/configured yet). */
export class UnsupportedCapabilityError extends ProviderError {
  constructor(readonly resource: string, reason: string) {
    super(`"${resource}" is not available from this source: ${reason}`, false);
  }
}

/** A required normalised field has no configured source field: we refuse to guess. */
export class UnverifiedMappingError extends ProviderError {
  constructor(readonly resource: string, readonly missing: string[]) {
    super(
      `The field mapping for "${resource}" is incomplete (missing: ${missing.join(", ")}). ` +
        "Field names must be verified against the studio system's official API specification before syncing.",
      false,
    );
  }
}
