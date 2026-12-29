// Sending to Apple's push service (APNs, design §16): HTTP/2, authenticated with a JWT signed by the
// owner's APNs key (.p8, ES256). The token is reused for 50 minutes (Apple wants 20–60).
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect } from "node:http2";
import type { PushAddress } from "../devices/device-registry.ts";
import type { Delivery, Notice, Notifier } from "./notifier.ts";

export interface ApnsKey {
  keyId: string;
  teamId: string;
  /** The .p8 file's contents (PEM). */
  pem: string;
}

export interface ApnsResult {
  ok: boolean;
  status: number;
  /** APNs's reason on failure, e.g. BadDeviceToken, Unregistered, InvalidProviderToken. */
  reason?: string;
}

export const APNS_HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
} as const;

const TOKEN_TTL_MS = 50 * 60_000;
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export class ApnsSender {
  private jwt?: { value: string; at: number; keyId: string; teamId: string };

  constructor(private readonly hosts: Record<PushAddress["environment"], string> = APNS_HOSTS) {}

  /** Checks a key can sign (a wrong file fails here, not at the first push). */
  static parseKey(pem: string): KeyObject {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "ec") throw new Error("That isn't an APNs key (an EC .p8 file from Apple).");
    return key;
  }

  async send(key: ApnsKey, to: PushAddress, payload: object, live = false): Promise<ApnsResult> {
    const body = JSON.stringify(payload);
    const client = connect(this.hosts[to.environment]);
    try {
      return await new Promise<ApnsResult>((resolve, reject) => {
        client.on("error", reject);
        const req = client.request({
          ":method": "POST",
          ":path": `/3/device/${to.token}`,
          authorization: `bearer ${this.token(key)}`,
          "apns-topic": live ? to.topic + ".push-type.liveactivity" : to.topic,
          "apns-push-type": live ? "liveactivity" : "alert",
          "apns-priority": "10",
          "content-type": "application/json",
        });
        req.setTimeout(15_000, () => req.close());
        let status = 0;
        let text = "";
        req.on("response", (h) => (status = Number(h[":status"])));
        req.setEncoding("utf8");
        req.on("data", (c: string) => (text += c));
        req.on("end", () => {
          let reason: string | undefined;
          try {
            reason = text ? (JSON.parse(text) as { reason?: string }).reason : undefined;
          } catch {
            reason = text.slice(0, 200);
          }
          resolve({ ok: status === 200, status, ...(reason ? { reason } : {}) });
        });
        req.on("error", reject);
        req.end(body);
      });
    } finally {
      client.close();
    }
  }

  private token(key: ApnsKey): string {
    const j = this.jwt;
    if (j && j.keyId === key.keyId && j.teamId === key.teamId && Date.now() - j.at < TOKEN_TTL_MS) return j.value;
    const now = Date.now();
    const unsigned = `${b64url(JSON.stringify({ alg: "ES256", kid: key.keyId }))}.${b64url(JSON.stringify({ iss: key.teamId, iat: Math.floor(now / 1000) }))}`;
    const sig = sign("sha256", Buffer.from(unsigned), { key: ApnsSender.parseKey(key.pem), dsaEncoding: "ieee-p1363" });
    this.jwt = { value: `${unsigned}.${b64url(sig)}`, at: now, keyId: key.keyId, teamId: key.teamId };
    return this.jwt.value;
  }
}

/** APNs answers meaning the device token is no longer valid: forget it. */
const GONE = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

/** Alerts straight to APNs, signed with the owner's own key (`krewbot push set-key`). */
export class ApnsNotifier implements Notifier {
  constructor(
    private readonly sender: ApnsSender,
    /** The APNs key, or undefined when push isn't set up. */
    private readonly key: () => Promise<ApnsKey | undefined>,
  ) {}

  async ready(): Promise<{ ok: true } | { ok: false; reason: string }> {
    return (await this.key()) ? { ok: true } : { ok: false, reason: "Push isn't set up: run `krewbot push set-key` first." };
  }

  async deliver(to: PushAddress[], n: Notice): Promise<Delivery[]> {
    return this.deliverWith(await this.key(), to, n); // the key once: on a Mac each read starts a Keychain process
  }

  /** deliver() with the key already read (RoutedNotifier reads it once to choose the route too). */
  async deliverWith(key: ApnsKey | undefined, to: PushAddress[], n: Notice): Promise<Delivery[]> {
    if (!to.length) return [];
    if (!key) return to.map(() => ({ ok: false, gone: false, reason: "Push isn't set up" }));
    const timestamp = Math.floor(Date.now() / 1000);
    const end = ["done", "failed", "stopped"].includes(n.activity ?? "");
    const payload = n.activity
      ? {
          aps: {
            timestamp,
            event: end ? "end" : "update",
            "content-state": { phase: n.activity },
            ...(end ? { "dismissal-date": timestamp - 1 } : { "stale-date": timestamp + 120 }),
          },
        }
      : {
          aps: { alert: { title: n.title, body: n.body }, sound: "default" },
          ...(n.chatId ? { chatId: n.chatId } : {}),
          ...(n.messageId ? { messageId: n.messageId } : {}),
          ...(n.browserId ? { browserId: n.browserId } : {}),
          ...(n.friendId ? { friendId: n.friendId } : {}),
        };
    return Promise.all(to.map((a) => this.deliverOne(key, a, payload, !!n.activity)));
  }

  private async deliverOne(key: ApnsKey, to: PushAddress, payload: object, live: boolean): Promise<Delivery> {
    let r: ApnsResult;
    try {
      r = await this.sender.send(key, to, payload, live);
    } catch (err) {
      return { ok: false, gone: false, reason: String(err) };
    }
    if (r.ok) return { ok: true };
    return { ok: false, gone: r.status === 410 || GONE.has(r.reason ?? ""), reason: `${r.status} ${r.reason ?? ""}`.trim() };
  }
}
