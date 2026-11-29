import type { Database } from "@/lib/database/types";
import { resolveProviders } from "@/modules/notifications/resolve";
import { loadMessagingContext } from "./context";

/**
 * Where promotional messages would actually go RIGHT NOW for an organization. Derived from the provider
 * set the engine itself resolves (never from a label), so the UI can never claim "mock" while live
 * delivery is possible, nor "live" while only mocks exist.
 */
export interface SendTarget {
  email: "mock" | "live";
  sms: "mock" | "live";
  promotionalSendingEnabled: boolean;
  allMock: boolean;
  /** One plain-English sentence for banners and confirmations. */
  text: string;
}

export async function loadSendTarget(db: Database, orgId: string): Promise<SendTarget> {
  const providers = await resolveProviders(db, orgId);
  const { promotionalSendingEnabled } = await loadMessagingContext(db, orgId);
  const email = providers.email.mode;
  const sms = providers.sms.mode;
  const allMock = email === "mock" && sms === "mock";
  const text = allMock
    ? "MOCK providers: messages are recorded in memory only. Nothing is delivered to any member."
    : promotionalSendingEnabled
      ? "LIVE provider selected and promotional sending is ON: real messages will be delivered to members who pass every check."
      : "A LIVE provider is selected but this organization's promotional sending switch is OFF: promotional messages are suppressed (live_sending_disabled), not sent.";
  return { email, sms, promotionalSendingEnabled, allMock, text };
}
