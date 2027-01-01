// Mails about what happened on one of the person's own accounts (a new passkey, a sign-in, a code, a changed password):
// kept together as one question in To-do, "Were these you?", that only the person closes. Such mails are the most copied
// by fraudsters, so the words are the server's: the sender's address, no link, no number, nothing the mail asks for.
import { logger } from "../core/log.ts";
import type { AccountNotice, TrackingItem } from "../protocol/models.ts";
import type { NewNotice, Tracking } from "../tracking/tracking.ts";
import { refKey } from "./refused-mail.ts";
import { cameAt, type FoundMail, type Mailbox, plainName, senderOf } from "./renewals.ts";

const log = logger("check-in");

export type NoticeKind = AccountNotice["what"];
export const NOTICE_KINDS = ["password", "recovery", "suspicious", "device", "passkey", "code", "app"] as const satisfies NoticeKind[];

/** What would be serious if it wasn't them: said at once. A code or an app's access only joins the list. */
const SAYS: Partial<Record<NoticeKind, (account: string) => string>> = {
  password: (a) => `the password of ${a} was changed`,
  recovery: (a) => `the recovery or sign-in settings of ${a} were changed`,
  suspicious: (a) => `there was a suspicious or blocked sign-in to ${a}`,
  device: (a) => `there was a sign-in to ${a} on a new device`,
  passkey: (a) => `a new passkey was added to ${a}`,
};

export interface NoticesDeps {
  /** `skipped`: some mail can't be searched here (an app or account that needs the person). */
  mailboxes(): { boxes: Mailbox[]; skipped: boolean };
  tracking: Pick<Tracking, "addNotice" | "noticed" | "untoldNotices" | "noticesTold">;
  chatId(): string;
}

export interface SeenNotice {
  source: string;
  sender: string;
  what: string;
  service: string;
}

export class AccountNotices {
  constructor(private readonly d: NoticesDeps) {}

  /** What the check-in reports. Nothing that may be real is dropped: what can't be checked is listed, and says so. */
  async note(n: SeenNotice): Promise<{ text: string } | { refused: string }> {
    const what = NOTICE_KINDS.find((k) => k === n.what);
    if (!what) return { refused: `\`what\` is one of ${NOTICE_KINDS.join(", ")}.` };
    const source = n.source.trim();
    const found = await this.find(source, n.sender.trim().toLowerCase());
    if (found === "none")
      return { refused: "That mail wasn't found from that address. Give the thread's id and the From address as they stand above." };
    const sender = found && senderOf(found.from);
    const said = n.service.replace(/\s+/g, " ").trim();
    // A name only where the address's own site has it: the sender writes the rest of the From line.
    const service = plainName(said) && sender && siteName(sender.address) === squeezed(said) ? said : undefined;
    const came = found ? cameAt(found) : NaN;
    const notice: NewNotice = {
      source,
      // Each mail counts: a thread of "Security alert" mails can hold a second, other sign-in.
      mailId: found?.id ?? "",
      what,
      // An address that spells out a phone number isn't shown.
      ...(sender && sender.address.replace(/\P{N}/gu, "").length <= 6 ? { sender: sender.address } : {}),
      ...(service ? { service } : {}),
      at: Number.isNaN(came) ? undefined : came,
      serious: !!SAYS[what],
    };
    return this.d.tracking.addNotice(this.d.chatId(), notice)
      ? { text: "Added to the person's account notices in To-do. Don't add or post it yourself, and write no line about it." }
      : { text: "Already there; nothing to do." };
  }

  /** What to say now about those that can't wait, each once; undefined when there are none. */
  message(): { text: string; item: TrackingItem; said: () => void } | undefined {
    const untold = this.d.tracking.untoldNotices();
    if (!untold) return undefined;
    const lines = untold.notices.map((n) => {
      const from = n.sender ? `A mail from \`${n.sender}\`` : "A mail from a sender I can't confirm";
      return `${from} says ${SAYS[n.what]?.(n.service ? `your ${n.service} account` : "one of your accounts") ?? noticeLabel(n.what)}.`;
    });
    const many = lines.length > 1;
    const end = `${many ? "Were these" : "Was that"} you? If not, open the site or app yourself, never through the mail, and change your password. Such mails are often faked. The question stays in your To-do until you answer it.`;
    return {
      text: many ? `${lines.map((l) => `- ${l}`).join("\n")}\n\n${end}` : `${lines[0]} ${end}`,
      item: untold.item,
      said: () => this.d.tracking.noticesTold(untold.notices.map((n) => n.id)),
    };
  }

  /** The newest mail of that thread from that address, one not noted yet first; "none" when every mailbox was asked; undefined when one didn't answer. */
  private async find(source: string, sender: string): Promise<FoundMail | "none" | undefined> {
    const { boxes, skipped } = this.d.mailboxes();
    let unread = skipped || !boxes.length;
    for (const box of boxes) {
      try {
        const { mails, partial } = await box.search(`from:${sender.replace(/[^\p{L}\p{N}@._+-]/gu, "")} newer_than:30d`, 50);
        const its = mails.filter((m) => box.ref(m).some((ref) => refKey(ref) === refKey(source)));
        its.sort((a, b) => (cameAt(b) || 0) - (cameAt(a) || 0));
        const mail = its.find((m) => m.id && !this.d.tracking.noticed(m.id)) ?? its[0];
        if (mail) return mail;
        unread ||= partial;
      } catch (err) {
        log.warn("a mailbox couldn't be searched for an account notice", { error: String(err) });
        unread = true;
      }
    }
    return unread ? undefined : "none";
  }
}

const squeezed = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The site's own label of an address: "google" of no-reply@accounts.google.com, "example" of a@mail.example.co.uk. */
function siteName(address: string): string {
  const labels = address.split("@").at(-1)!.toLowerCase().split(".");
  const secondLevel = labels.length > 2 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3;
  return squeezed(labels.at(secondLevel ? -3 : -2) ?? "");
}

/** A notice in a few words, for the list. */
export function noticeLabel(what: NoticeKind): string {
  return {
    password: "Password changed",
    recovery: "Recovery or sign-in settings changed",
    suspicious: "Suspicious or blocked sign-in",
    device: "Sign-in on a new device",
    passkey: "New passkey",
    code: "Sign-in code",
    app: "An app got access",
  }[what];
}
