// Push notifications (design §16): what the apps would show as a notification, sent through APNs to the
// devices that have no live connection. A connected app already shows it as a local notification, so
// nothing appears twice. Pushed: alerts (finished scheduled tasks, urgent Tracking items, the browser
// needing the user) and approvals waiting or about to expire. Never the Feed.
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import type { DeviceRegistry, PushAddress } from "../devices/device-registry.ts";
import type { EventEnvelope } from "../protocol/events.ts";
import type { Message } from "../protocol/models.ts";
import type { ActivityPhase, Delivery, Notice, Notifier } from "./notifier.ts";

export type { Notice } from "./notifier.ts";

const log = logger("push");

type Progress = {
  deviceId: string;
  phase: "working" | "tools" | "writing";
  address?: PushAddress;
  lastSent?: number;
  deferred?: ReturnType<typeof setTimeout>;
};
export class Push {
  // Unlike an alert token, an activity address belongs to exactly one accepted message.
  private progress = new Map<string, Progress>();
  // One ActivityKit token per paired device for the assistant-wide view. Work itself lives in the runner.
  private activities = new Map<string, Progress>();
  private alerted = new WeakMap<Message, Set<string>>();

  ongoingWork(deviceId: string, address?: PushAddress) {
    const chatId = this.d.ongoingChat?.(deviceId);
    const previous = this.activities.get(deviceId);
    if (!chatId) {
      if (previous) {
        this.activities.delete(deviceId);
        this.updateActivity(previous, "done");
      }
    } else if (address && previous?.address?.token !== address.token) {
      if (previous) clearTimeout(previous.deferred);
      const p: Progress = { deviceId, phase: "working", address };
      this.activities.set(deviceId, p);
      this.updateActivity(p, p.phase);
    } else if (previous && address) previous.address = address;
    return chatId;
  }

  private refreshQueued = false;
  private refreshActivities() {
    if (!this.activities.size || this.refreshQueued) return;
    this.refreshQueued = true;
    // Observe after synchronous transfers (worker to result, schedule to pending report).
    queueMicrotask(() => {
      this.refreshQueued = false;
      for (const id of this.activities.keys()) this.ongoingWork(id);
    });
  }

  activity(deviceId: string, id: string, address?: PushAddress) {
    const p = this.progress.get(id);
    if (!p || p.deviceId !== deviceId) return "inactive" as const;
    if (address) {
      const rotated = p.address?.token !== address.token;
      p.address = address;
      if (rotated) {
        p.lastSent = undefined;
        this.updateActivity(p, p.phase);
      }
    }
    return p.phase;
  }

  private track(task: Promise<unknown>) {
    const p = task.then(
      () => {},
      () => log.warn("push failed"),
    );
    this.sending.add(p);
    void p.finally(() => this.sending.delete(p));
  }

  private updateActivity(p: Progress, activity: ActivityPhase) {
    clearTimeout(p.deferred);
    if (!p.address) return;
    // Coalesce rapid transitions, keeping the latest stage. Never delay settlement.
    const wait = (p.lastSent ?? 0) + 5000 - Date.now();
    if (activity === p.phase && wait > 0) {
      p.deferred = setTimeout(() => this.updateActivity(p, p.phase), wait);
      return;
    }
    const owner = this.d.devices.pushTargets().find((t) => t.deviceId === p.deviceId);
    if (!owner || owner.address.topic !== p.address.topic || owner.address.environment !== p.address.environment) return;
    p.lastSent = Date.now();
    this.track(this.d.notifier.deliver([p.address], { title: "", body: "", activity }));
  }

  watchReply(deviceId: string, message: Message) {
    const p: Progress = { deviceId, phase: "working" };
    this.progress.set(message.id, p);
    let off: (() => void) | undefined;
    return {
      started: () => {
        off = this.d.events.subscribe((e) => {
          if (
            e.type !== "message.upserted" ||
            e.message.chatId !== message.chatId ||
            e.message.author !== "agent" ||
            e.message.status !== "streaming"
          )
            return;
          const part = e.message.parts.at(-1);
          const phase = part?.type === "tool" ? "tools" : part?.type === "text" ? "writing" : "working";
          if (phase === p.phase) return;
          p.phase = phase;
          this.updateActivity(p, phase);
        });
      },
      finish: (reply?: Message) => {
        off?.();
        if (!this.progress.delete(message.id)) return;
        const phase = !reply ? "stopped" : reply.status === "error" ? "failed" : reply.error ? "stopped" : "done";
        this.updateActivity(p, phase);
        if (!reply || phase === "stopped") return;
        const seen = this.alerted.get(reply) ?? new Set<string>();
        if (seen.has(deviceId)) return;
        seen.add(deviceId);
        this.alerted.set(reply, seen);
        const target = this.d.devices.pushTargets().find((t) => t.deviceId === deviceId && !t.connected);
        if (target)
          this.track(
            this.send([target], {
              title: this.d.assistantName?.() ?? "KrewBot",
              body: phase === "failed" ? "I couldn’t finish your request. Open the chat to see why." : "Your reply is ready.",
              chatId: message.chatId,
              collapseId: reply.id,
            }),
          );
      },
    };
  }

  /** Approvals already announced, so later updates of the same pending approval don't push again. */
  private announced = new Set<number>();
  /** Pushes on their way, for `settled`. */
  private sending = new Set<Promise<void>>();

  constructor(
    private readonly d: {
      devices: DeviceRegistry;
      events: EventHub;
      /** How alerts are delivered. */
      notifier: Notifier;
      ongoingChat?: (deviceId: string) => string | undefined;
      /** The assistant's name, the test notification's title. */
      assistantName?: () => string;
    },
  ) {}

  start(): () => void {
    return this.d.events.subscribe((e) => {
      if (
        e.type === "chat.upserted" ||
        e.type === "chat.deleted" ||
        e.type === "worker.upserted" ||
        e.type === "worker.deleted" ||
        e.type === "schedule.upserted" ||
        e.type === "schedule.deleted"
      )
        this.refreshActivities();
      if (e.type === "device.removed") {
        clearTimeout(this.activities.get(e.deviceId)?.deferred);
        this.activities.delete(e.deviceId);
        for (const [id, p] of this.progress)
          if (p.deviceId === e.deviceId) {
            clearTimeout(p.deferred);
            p.address = undefined;
            this.progress.delete(id);
          }
      }
      const n = noticeOf(e, this.announced);
      if (!n) return;
      this.track(this.notify(n));
    });
  }

  /** Once the pushes started so far are sent (the goodbye goes before the machine does). */
  async settled(): Promise<void> {
    await Promise.all([...this.sending]);
  }

  /** Pushes to every device that can be pushed to and isn't connected now. */
  async notify(n: Notice): Promise<void> {
    const targets = this.d.devices.pushTargets().filter((t) => !t.connected);
    if (targets.length) await this.send(targets, n);
  }

  /** Pushes to these devices, connected or not (an account card: each shows it once). */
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
        ...(e.messageId ? { messageId: e.messageId } : {}),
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
