import { randomUUID } from "node:crypto";
import type { Channel } from "./policy";

/**
 * Provider interfaces. Real providers (Resend, Twilio) implement the same contract and
 * live in their own files; the product depends only on these interfaces.
 */
export interface OutboundMessage {
  channel: Channel;
  /** Email address or E.164 phone number. Never logged. */
  to: string;
  subject?: string;
  body: string;
  /** Used by providers for their own idempotency / correlation. */
  idempotencyKey: string;
  unsubscribeUrl?: string;
}

export interface SendResult {
  providerMessageId: string;
}

export interface MessageProvider {
  readonly name: string;
  readonly channel: Channel;
  /** "mock" providers never contact any external service. */
  readonly mode: "mock" | "live";
  send(msg: OutboundMessage): Promise<SendResult>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

/** In-memory sink that records what WOULD have been sent. Used for demo mode and tests. */
export class MockProvider implements MessageProvider {
  readonly mode = "mock" as const;
  readonly sent: OutboundMessage[] = [];
  failNext: ProviderError | null = null;

  constructor(readonly name: string, readonly channel: Channel) {}

  async send(msg: OutboundMessage): Promise<SendResult> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.sent.push(msg);
    return { providerMessageId: `mock_${this.channel}_${randomUUID()}` };
  }
}

export interface ProviderSet {
  email: MessageProvider;
  sms: MessageProvider;
  in_app: MessageProvider;
  wallet: MessageProvider;
}

export interface MockProviderSet extends ProviderSet {
  email: MockProvider;
  sms: MockProvider;
  in_app: MockProvider;
  wallet: MockProvider;
  all: MockProvider[];
}

export function createMockProviders(): MockProviderSet {
  const email = new MockProvider("mock-email", "email");
  const sms = new MockProvider("mock-sms", "sms");
  const in_app = new MockProvider("mock-in-app", "in_app");
  const wallet = new MockProvider("mock-wallet", "wallet");
  return { email, sms, in_app, wallet, all: [email, sms, in_app, wallet] };
}

/**
 * Process-wide provider set. Demo/dev always uses mocks. Live providers are wired in
 * Phase D behind MESSAGING_ENABLED and per-organization settings; until then this
 * function can only ever return mocks, so no external message can be sent.
 */
const g = globalThis as unknown as { __ocpProviders?: ReturnType<typeof createMockProviders> };
export function getProviders(): ProviderSet {
  return (g.__ocpProviders ??= createMockProviders());
}
export function getMockProviders() {
  return (g.__ocpProviders ??= createMockProviders());
}
