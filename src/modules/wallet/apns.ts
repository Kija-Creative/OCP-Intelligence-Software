import { connect } from "node:http2";
import { logger } from "@/lib/logging/logger";

/**
 * Apple Push Notification client for Wallet pass updates. A Wallet push carries NO payload: it only
 * tells the device to call the web service for the new pass. It is a pass-refresh mechanism, NOT a
 * substitute for SMS/email marketing and is never used for promotions.
 */
export interface PushResult {
  status: number;
  /** 410 = the device no longer wants updates for this pass (unregister it). */
  gone: boolean;
}

export interface ApnsClient {
  readonly mode: "mock" | "live";
  push(pushToken: string, passTypeIdentifier: string): Promise<PushResult>;
}

export class MockApnsClient implements ApnsClient {
  readonly mode = "mock" as const;
  readonly sent: { pushToken: string; passTypeIdentifier: string }[] = [];
  /** Tokens that should answer 410 Gone. */
  gone = new Set<string>();
  async push(pushToken: string, passTypeIdentifier: string): Promise<PushResult> {
    this.sent.push({ pushToken, passTypeIdentifier });
    return this.gone.has(pushToken) ? { status: 410, gone: true } : { status: 200, gone: false };
  }
}

/**
 * Live APNs over HTTP/2 using the Pass Type ID certificate as the TLS client certificate.
 * UNVERIFIED against Apple's servers (no certificate available while building); structure follows
 * Apple's documented `POST /3/device/{token}` with `apns-topic` = pass type identifier.
 */
export class Http2ApnsClient implements ApnsClient {
  readonly mode = "live" as const;
  constructor(private tls: { cert: string; key: string; passphrase?: string }, private host = "https://api.push.apple.com") {}

  push(pushToken: string, passTypeIdentifier: string): Promise<PushResult> {
    if (!/^[0-9a-fA-F]{32,200}$/.test(pushToken)) return Promise.resolve({ status: 400, gone: false });
    return new Promise((resolve, reject) => {
      const session = connect(this.host, { cert: this.tls.cert, key: this.tls.key, passphrase: this.tls.passphrase });
      session.setTimeout(10_000, () => { session.destroy(); reject(new Error("APNs timeout")); });
      session.on("error", (e) => { logger.warn("apns session error", { error: e.message }); reject(e); });
      const req = session.request({ ":method": "POST", ":path": `/3/device/${pushToken}`, "apns-topic": passTypeIdentifier, "apns-push-type": "background", "apns-priority": "5" });
      let status = 0;
      req.on("response", (h) => { status = Number(h[":status"] ?? 0); });
      req.on("end", () => { session.close(); resolve({ status, gone: status === 410 }); });
      req.on("error", (e) => { session.destroy(); reject(e); });
      req.end("{}");
    });
  }
}
