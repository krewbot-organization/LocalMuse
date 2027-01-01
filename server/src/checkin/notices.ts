// Mails about what happened on one of the person's own accounts (a new passkey, a sign-in, a code, a changed password):
// kept together as one question in To-do, "Were these you?", that only the person closes. Such mails are the most copied
// by fraudsters, so the words are the server's: the sender's address, no link, no number, nothing the mail asks for.
import { logger } from "../core/log.ts";
import type { AccountNotice, TrackingItem } from "../protocol/models.ts";
import type { NewNotice, Tracking } from "../tracking/tracking.ts";
import { changedBySubject } from "./notice-words.ts";
import { ANYONES, refKey } from "./refused-mail.ts";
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

/** A mail can come in a while after the time it names. */
const LATE_MS = 3_600_000;

export interface NoticesDeps {
  /** `skipped`: some mail can't be searched here (an app or account that needs the person). */
  mailboxes(): { boxes: Mailbox[]; skipped: boolean };
  tracking: Pick<Tracking, "addNotice" | "list" | "noticed" | "untoldNotices" | "noticesTold">;
  chatId(): string;
  now(): number;
}

export interface SeenNotice {
  source: string;
  sender: string;
  what: string;
  service: string;
}

export class AccountNotices {
  /** When the check-in's new mails begin: an older one in the same thread isn't news. */
  since = 0;

  constructor(private readonly d: NoticesDeps) {}

  /** What the check-in reports. Nothing that may be real is dropped: what can't be checked is listed, and says so. */
  async note(n: SeenNotice): Promise<{ text: string } | { refused: string }> {
    const what = NOTICE_KINDS.find((k) => k === n.what);
    if (!what) return { refused: `\`what\` is one of ${NOTICE_KINDS.join(", ")}.` };
    const source = n.source.trim();
    const found = await this.find(source, n.sender.trim().toLowerCase());
    if (found === "none")
      return { refused: "That mail wasn't found from that address. Give the thread's id and the From address as they stand above." };
    return this.add(source, what, found, n.service)
      ? { text: "Added to the person's account notices in To-do. Don't add or post it yourself, and write no line about it." }
      : { text: "Already there; nothing to do." };
  }

  /**
   * After a check-in: mails since then whose subject says a password or a way back into an account was changed, and that it
   * neither noted nor put in To-do. Nobody would see them again, so they're listed here. False when a mailbox
   * didn't answer: those are looked for again next time.
   */
  async addMissed(since: number): Promise<boolean> {
    let all = true;
    const days = Math.max(1, Math.ceil((this.d.now() - since) / 86_400_000)) + 1;
    for (const box of this.d.mailboxes().boxes) {
      try {
        const { mails, partial } = await box.search(`newer_than:${days}d`, 50);
        all &&= !partial;
        for (const m of mails) {
          const what = changedBySubject(m.subject);
          const source = box.ref(m)[0];
          if (!what || !m.id || !source || cameAt(m) < since - LATE_MS || this.d.tracking.noticed(m.id)) continue;
          const refs = new Set(box.ref(m).map(refKey));
          if (this.d.tracking.list().some((i) => i.sourceRef && refs.has(refKey(i.sourceRef)) && i.updatedAt >= since)) continue;
          if (this.add(source, what, m, senderOf(m.from)?.name ?? ""))
            log.info("an account notice the check-in passed by was added", { what });
        }
      } catch (err) {
        log.warn("a mailbox couldn't be searched for missed account notices", { error: String(err) });
        all = false;
      }
    }
    return all;
  }

  private add(source: string, what: NoticeKind, found: FoundMail | undefined, name: string): boolean {
    const sender = found && senderOf(found.from);
    const said = name.replace(/\s+/g, " ").trim();
    // A name only where the address's own site has it: the sender writes the rest of the From line.
    const service = plainName(said) && sender && siteName(sender.address) === (squeezed(said) || undefined) ? said : undefined;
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
    return this.d.tracking.addNotice(this.d.chatId(), notice);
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
        const mail = its.find((m) => m.id && !this.d.tracking.noticed(m.id) && !(cameAt(m) < this.since - LATE_MS)) ?? its[0];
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

/** A name as its site would write it: "Example Mail" is examplemail. A hyphen stays: pay-pal isn't paypal. */
const squeezed = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}-]/gu, "");

/** Endings a company's own site has: these, or a country's (not those anyone uses as a word, such as .io or .me). */
const ENDINGS = new Set(["com", "org", "net", "example"]);
const NOT_COUNTRIES = new Set("io ai me tv co cc ws to ly gg sh so fm am vc la gs st im pw nu tk ml ga cf gq".split(" "));
/** What stands between a name and a country's ending: co.uk, com.br. */
const SECOND = new Set("co com org net or ne ac gov gob gouv edu".split(" "));

/** The site's own label of an address: "google" of no-reply@accounts.google.com, "example" of a@mail.example.co.uk; "" when the site could be anyone's. */
function siteName(address: string): string {
  const site = address.split("@").at(-1)!.toLowerCase();
  const labels = site.split(".");
  const end = labels.at(-1)!;
  const country = end.length === 2 && !NOT_COUNTRIES.has(end);
  const two = country && labels.length > 2 && SECOND.has(labels.at(-2)!);
  const name = labels.at(two ? -3 : -2) ?? "";
  if (!(ENDINGS.has(end) || country) || ANYONES.test(labels.slice(two ? -3 : -2).join("."))) return "";
  return name;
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
