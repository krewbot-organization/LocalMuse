// How an alert reaches a device that isn't connected (design §16). Push decides what
// to send and to which devices; a Notifier delivers it. The default sends through APNs with the owner's
// own key; others would hand it to a push relay (encrypted end to end) or to a gateway's queue.
import type { PushAddress } from "../devices/device-registry.ts";

export type ActivityPhase = "working" | "tools" | "writing" | "done" | "failed" | "stopped";
export interface Notice {
  activity?: ActivityPhase;
  title: string;
  body: string;
  chatId?: string;
  /** The message it's about: a tap on it is reported back (messages.tapped). */
  messageId?: string;
  /** Opens this browser's live view, the user in control (a "needs you in the browser" alert). */
  browserId?: string;
  /** Opens what to share with this new friend (friends.md, 2026-11-27). */
  friendId?: string;
  /**
   * A KrewBot account card (the cloud's protocol): a device signed in with the account's Apple
   * ID and asks to join (Allow/Deny), or `joined` by itself (autoJoin). One per joining device: `collapseId`.
   */
  kind?: "account-join";
  join?: { did: string; name: string; platform: string; oh: string; joined?: true };
  /** The relay's APNs collapse ID: a later push with the same one replaces it on the device. */
  collapseId?: string;
}

/** ok; or not delivered, and `gone` when the address is no longer valid (the app was deleted, the token changed). */
export type Delivery = { ok: true } | { ok: false; gone: boolean; reason: string };

export interface Notifier {
  /** Whether alerts can be delivered now, and what to do when they can't. */
  ready(): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** One alert to several devices: one result each, in order. Set up once per call (an APNs key read). */
  deliver(to: PushAddress[], notice: Notice): Promise<Delivery[]>;
}
