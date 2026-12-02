// Push notifications (design §16): what the apps would show as a notification, sent through APNs to the
// devices that have no live connection. A connected app already shows it as a local notification, so
// nothing appears twice. Pushed: alerts (finished scheduled tasks, urgent Tracking items, the browser
// needing the user) and approvals waiting or about to expire. Never the Feed.
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import type { DeviceRegistry, PushAddress } from "../devices/device-registry.ts";
import type { EventEnvelope } from "../protocol/events.ts";
import type { Delivery, Notice, Notifier } from "./notifier.ts";

export type { Notice } from "./notifier.ts";

const log = logger("push");

export class Push {
  /** Approvals already announced, so later updates of the same pending approval don't push again. */
  private announced = new Set<number>();
  /** Pushes on their way, for `settled`. */
  private sending = new Set<Promise<void>>();

  constructor(
    private readonly d: {
      devices: DeviceRegistry;
      events: EventHub;
      /** How alerts are delivered (S11). */
      notifier: Notifier;
      /** The assistant's name (name D19), the test notification's title. */
      assistantName?: () => string;
    },
  ) {}

  start(): () => void {
    return this.d.events.subscribe((e) => {
      const n = noticeOf(e, this.announced);
      if (!n) return;
      const p = this.notify(n).catch((err) => log.warn("push failed", { error: String(err) }));
      this.sending.add(p);
      void p.finally(() => this.sending.delete(p));
    });
  }

  /** Once the pushes started so far are sent (the goodbye goes before the machine does, D113). */
  async settled(): Promise<void> {
    await Promise.all([...this.sending]);
  }

  /** Pushes to every device that can be pushed to and isn't connected now. */
  async notify(n: Notice): Promise<void> {
    const targets = this.d.devices.pushTargets().filter((t) => !t.connected);
    if (targets.length) await this.send(targets, n);
  }

  /** Pushes to these devices, connected or not (an account card, §8: each shows it once). */
  async toDevices(deviceIds: string[], n: Notice): Promise<void> {
    const targets = this.d.devices.pushTargets().filter((t) => deviceIds.includes(t.deviceId));
    if (targets.length) await this.send(targets, n);
  }

  /** A test notification to every device with a push address, connected or not (`krewbot push test`). */
  async test(): Promise<{ sent: number; errors: string[] }> {
    const ready = await this.d.notifier.ready();
    if (!ready.ok) return { sent: 0, errors: [ready.reason] };
    const targets = this.d.devices.pushTargets();
    if (!targets.length) return { sent: 0, errors: ["No device has registered for push yet: open the iPhone app once."] };
    const results = await this.send(targets, { title: this.d.assistantName?.() ?? "KrewBot", body: "Push notifications work." });
    const errors = results.flatMap((r, i) => (r.ok ? [] : [`${targets[i]!.deviceId}: ${r.reason}`]));
    return { sent: results.length - errors.length, errors };
  }

  private async send(targets: Array<{ deviceId: string; address: PushAddress }>, n: Notice): Promise<Delivery[]> {
    const results = await this.d.notifier.deliver(
      targets.map((t) => t.address),
      n,
    );
    results.forEach((r, i) => {
      if (r.ok) return;
      const { deviceId } = targets[i]!;
      log.warn("push not delivered", { deviceId, reason: r.reason });
      if (r.gone) this.d.devices.setPushAddress(deviceId, null);
    });
    return results;
  }
}

function noticeOf(e: EventEnvelope, announced: Set<number>): Notice | undefined {
  switch (e.type) {
    case "alert":
      return {
        title: e.title,
        body: e.body,
        chatId: e.chatId,
        ...(e.browserId ? { browserId: e.browserId } : {}),
        ...(e.friendId ? { friendId: e.friendId } : {}),
      };
    case "approval.upserted": {
      const a = e.approval;
      if (a.status !== "pending" || announced.has(a.id)) return undefined;
      announced.add(a.id);
      return { title: `Approval #${a.id} is waiting`, body: a.action, chatId: a.chatId };
    }
    case "approval.reminder": {
      const a = e.approval;
      const title = e.reason === "expiry_day" ? `Approval #${a.id} expires today` : `Approval #${a.id} is still waiting`;
      return { title, body: a.action, chatId: a.chatId };
    }
    default:
      return undefined;
  }
}
