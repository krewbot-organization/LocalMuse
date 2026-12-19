// Mail over IMAP and SMTP (decisions of 2026-11-08). One connection per
// call, logged out after. Threads are the chain of Message-IDs (In-Reply-To/References): a thread's id is
// the Message-ID of its first message. Message ids are "<mailbox>:<uid>".
import { ImapFlow, type FetchMessageObject, type MessageStructureObject, type SearchObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { AccountApiError, type MailMessage, type MailSummary, type OutgoingMail } from "./types.ts";
import type { ServerConfig } from "./presets.ts";

export interface MailLogin {
  email: string;
  username: string;
  password: string;
  servers: ServerConfig;
}

const SNIPPET = 200;

export class ImapMail {
  constructor(private readonly login: MailLogin) {}

  private async session<T>(run: (c: ImapFlow) => Promise<T>): Promise<T> {
    const { imap } = this.login.servers;
    const c = new ImapFlow({
      host: imap.host,
      port: imap.port,
      secure: imap.secure,
      // Never a login in the clear (security audit 2026-12-03, #13/#23): without TLS from the start, STARTTLS or fail.
      ...(imap.secure ? {} : { doSTARTTLS: true }),
      auth: { user: this.login.username, pass: this.login.password },
      logger: false,
    });
    await c.connect();
    try {
      return await run(c);
    } finally {
      await c.logout().catch(() => c.close());
    }
  }

  /** Checks that the login works (IMAP and SMTP). */
  async verify(): Promise<void> {
    await this.session(async (c) => {
      await c.status("INBOX", { messages: true });
    });
    await this.transport().verify();
  }

  private transport() {
    const { smtp } = this.login.servers;
    return nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      // A server that doesn't offer STARTTLS (or one an attacker stripped it from) fails before AUTH.
      requireTLS: !smtp.secure,
      auth: { user: this.login.username, pass: this.login.password },
    });
  }

  async searchMail(query: string, max: number): Promise<MailSummary[]> {
    return this.session(async (c) => {
      const lock = await c.getMailboxLock("INBOX");
      try {
        const uids = ((await c.search(toImapSearch(query), { uid: true })) || []).slice(-max);
        return (await this.summaries(c, "INBOX", uids)).reverse();
      } finally {
        lock.release();
      }
    });
  }

  async mailSummaries(ids: string[]): Promise<MailSummary[]> {
    const byBox = new Map<string, number[]>();
    for (const id of ids) {
      const { box, uid } = parseId(id);
      byBox.set(box, [...(byBox.get(box) ?? []), uid]);
    }
    return this.session(async (c) => {
      const out: MailSummary[] = [];
      for (const [box, uids] of byBox) {
        const lock = await c.getMailboxLock(box);
        try {
          out.push(...(await this.summaries(c, box, uids)));
        } finally {
          lock.release();
        }
      }
      return out;
    });
  }

  private async summaries(c: ImapFlow, box: string, uids: number[]): Promise<MailSummary[]> {
    if (!uids.length) return [];
    const msgs = await c.fetchAll(
      uids.join(","),
      { uid: true, envelope: true, flags: true, bodyStructure: true, headers: ["references", "in-reply-to"] },
      { uid: true },
    );
    const out: MailSummary[] = [];
    for (const m of msgs) {
      const text = await this.text(c, m, 4_000);
      out.push({ ...summary(box, m), snippet: text.replace(/\s+/g, " ").trim().slice(0, SNIPPET) });
    }
    return out;
  }

  /** The message's plain text (or its HTML with the tags stripped). */
  private async text(c: ImapFlow, m: FetchMessageObject, maxBytes?: number): Promise<string> {
    const part = m.bodyStructure && textPart(m.bodyStructure);
    if (!part) return "";
    const dl = await c.download(String(m.uid), part.part ?? "1", { uid: true, ...(maxBytes ? { maxBytes } : {}) });
    if (!("content" in dl) || !dl.content) return "";
    const chunks: Buffer[] = [];
    for await (const chunk of dl.content) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return part.type === "text/html" ? stripHtml(raw) : raw;
  }

  async readThread(threadId: string): Promise<MailMessage[]> {
    return this.session(async (c) => {
      const out: Array<MailMessage & { at: number }> = [];
      for (const box of await this.threadBoxes(c)) {
        const lock = await c.getMailboxLock(box);
        try {
          const uids =
            (await c.search(
              {
                or: [{ header: { "message-id": threadId } }, { header: { references: threadId } }, { header: { "in-reply-to": threadId } }],
              },
              { uid: true },
            )) || [];
          if (!uids.length) continue;
          const msgs = await c.fetchAll(
            uids.join(","),
            { uid: true, envelope: true, flags: true, bodyStructure: true, headers: ["references", "in-reply-to"] },
            { uid: true },
          );
          for (const m of msgs) {
            const body = await this.text(c, m);
            out.push({
              ...summary(box, m),
              snippet: body.replace(/\s+/g, " ").trim().slice(0, SNIPPET),
              cc: addresses(m.envelope?.cc),
              messageIdHeader: m.envelope?.messageId ?? "",
              body,
              at: new Date(m.envelope?.date ?? 0).getTime(),
            });
          }
        } finally {
          lock.release();
        }
      }
      if (!out.length) throw new AccountApiError(404, "No such thread");
      return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...m }) => m);
    });
  }

  async threadInfo(threadId: string): Promise<{ from: string; subject: string }> {
    const t = await this.readThread(threadId);
    return { from: t.at(-1)!.from, subject: t[0]!.subject };
  }

  /** The inbox and the Sent folder (replies the user wrote are part of the thread). */
  private async threadBoxes(c: ImapFlow): Promise<string[]> {
    const sent = (await c.list()).find((b) => b.specialUse === "\\Sent")?.path;
    return sent ? ["INBOX", sent] : ["INBOX"];
  }

  private async build(mail: OutgoingMail): Promise<{ raw: Buffer; envelope: { from: string; to: string[] } }> {
    let subject = mail.subject ?? "";
    let inReplyTo: string | undefined;
    if (mail.threadId) {
      const last = (await this.readThread(mail.threadId)).at(-1);
      if (last) {
        if (!subject) subject = /^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`;
        inReplyTo = last.messageIdHeader || undefined;
      }
    }
    const raw = await new MailComposer({
      from: this.login.email,
      to: mail.to,
      cc: mail.cc,
      subject,
      text: mail.body,
      ...(inReplyTo ? { inReplyTo, references: mail.threadId === inReplyTo ? [inReplyTo] : [mail.threadId!, inReplyTo] } : {}),
    })
      .compile()
      .build();
    return { raw, envelope: { from: this.login.email, to: [...mail.to, ...(mail.cc ?? [])] } };
  }

  async createDraft(mail: OutgoingMail): Promise<{ id: string }> {
    const { raw } = await this.build(mail);
    return this.session(async (c) => {
      const drafts = (await c.list()).find((b) => b.specialUse === "\\Drafts")?.path ?? "Drafts";
      const r = await c.append(drafts, raw, ["\\Draft", "\\Seen"]);
      return { id: `${drafts}:${r ? (r.uid ?? 0) : 0}` };
    });
  }

  async send(mail: OutgoingMail): Promise<{ id: string; threadId: string }> {
    const { raw, envelope } = await this.build(mail);
    const info = await this.transport().sendMail({ envelope, raw });
    const messageId = String(info.messageId ?? "");
    // Most IMAP providers don't keep what was sent over SMTP: keep it in Sent, as a mail app would.
    const id = await this.session(async (c) => {
      const sent = (await c.list()).find((b) => b.specialUse === "\\Sent")?.path;
      if (!sent) return messageId;
      const r = await c.append(sent, raw, ["\\Seen"]);
      return `${sent}:${r ? (r.uid ?? 0) : 0}`;
    });
    return { id, threadId: mail.threadId ?? messageId };
  }

  /**
   * Moves one message (IMAP MOVE, or copy and delete where the server lacks it). Archive, Trash and Junk are the
   * account's special-use folders, found by their flags, so a provider's own names ("Deleted Messages") work.
   */
  async moveMail(id: string, to: string): Promise<{ id: string }> {
    const { box, uid } = parseId(id);
    return this.session(async (c) => {
      const boxes = await c.list();
      const special = { archive: "\\Archive", trash: "\\Trash", junk: "\\Junk" }[to.toLowerCase()];
      const target = special
        ? boxes.find((b) => b.specialUse === special)?.path
        : to.toLowerCase() === "inbox"
          ? "INBOX"
          : boxes.find((b) => b.path === to || b.name === to)?.path;
      if (!target) throw new AccountApiError(404, `No ${special ? `${to} folder` : `folder “${to}”`} in this account`);
      const lock = await c.getMailboxLock(box);
      try {
        const moved = await c.messageMove(String(uid), target, { uid: true });
        const newUid = moved && typeof moved === "object" ? moved.uidMap?.get(uid) : undefined;
        if (!moved) throw new AccountApiError(404, `No message ${id}`);
        return { id: `${target}:${newUid ?? 0}` };
      } finally {
        lock.release();
      }
    });
  }

  /** Sets or clears \Flagged on one message. */
  async flagMail(id: string, flagged: boolean): Promise<void> {
    const { box, uid } = parseId(id);
    await this.session(async (c) => {
      const lock = await c.getMailboxLock(box);
      try {
        if (!(await c.fetchOne(String(uid), { uid: true }, { uid: true }))) throw new AccountApiError(404, `No message ${id}`);
        const set = flagged ? c.messageFlagsAdd.bind(c) : c.messageFlagsRemove.bind(c);
        await set(String(uid), ["\\Flagged"], { uid: true });
      } finally {
        lock.release();
      }
    });
  }

  /** "<uidValidity>:<uidNext>" of the inbox. */
  async mailCursor(): Promise<string> {
    return this.session(async (c) => {
      const s = await c.status("INBOX", { uidNext: true, uidValidity: true });
      if (!s) throw new Error("Couldn't read the inbox");
      return `${s.uidValidity}:${s.uidNext}`;
    });
  }

  async mailAddedSince(cursor: string): Promise<{ messages: Array<{ id: string; threadId: string }>; historyId: string } | "expired"> {
    const [validity, next] = cursor.split(":");
    return this.session(async (c) => {
      const s = await c.status("INBOX", { uidNext: true, uidValidity: true });
      if (!s || String(s.uidValidity) !== validity) return "expired";
      const now = `${s.uidValidity}:${s.uidNext}`;
      if (Number(s.uidNext) <= Number(next)) return { messages: [], historyId: now };
      const lock = await c.getMailboxLock("INBOX");
      try {
        const msgs = await c.fetchAll(`${next}:*`, { uid: true, envelope: true, headers: ["references", "in-reply-to"] }, { uid: true });
        return {
          messages: msgs.filter((m) => m.uid >= Number(next)).map((m) => ({ id: `INBOX:${m.uid}`, threadId: threadOf(m) })),
          historyId: now,
        };
      } finally {
        lock.release();
      }
    });
  }
}

function parseId(id: string): { box: string; uid: number } {
  const i = id.lastIndexOf(":");
  return { box: id.slice(0, i) || "INBOX", uid: Number(id.slice(i + 1)) };
}

function summary(box: string, m: FetchMessageObject): Omit<MailSummary, "snippet"> {
  return {
    id: `${box}:${m.uid}`,
    threadId: threadOf(m),
    from: addresses(m.envelope?.from),
    to: addresses(m.envelope?.to),
    subject: m.envelope?.subject ?? "",
    date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : "",
    unread: !m.flags?.has("\\Seen"),
  };
}

/** The thread's root Message-ID: the first in References, else In-Reply-To, else the message's own. */
export function threadOf(m: FetchMessageObject): string {
  const headers = m.headers?.toString("utf8") ?? "";
  const refs = headers.match(/^references:\s*((?:.*(?:\r?\n[ \t].*)*))/im)?.[1]?.match(/<[^>]+>/g);
  if (refs?.length) return refs[0]!;
  const reply = headers.match(/^in-reply-to:\s*(<[^>]+>)/im)?.[1];
  return reply ?? m.envelope?.messageId ?? `${m.uid}`;
}

function addresses(list?: Array<{ name?: string; address?: string }>): string {
  return (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : (a.address ?? ""))).join(", ");
}

function textPart(s: MessageStructureObject): MessageStructureObject | undefined {
  const all: MessageStructureObject[] = [];
  const walk = (n: MessageStructureObject) => {
    all.push(n);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(s);
  const attachment = (n: MessageStructureObject) => n.disposition === "attachment";
  return all.find((n) => n.type === "text/plain" && !attachment(n)) ?? all.find((n) => n.type === "text/html" && !attachment(n));
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/**
 * The mail tools take Gmail's search syntax; over IMAP the common parts work: from:, to:, cc:, subject:,
 * is:unread / is:read / is:starred, newer_than:Nd, older_than:Nd, after:YYYY/MM/DD, before:YYYY/MM/DD,
 * and plain words (searched in the whole message).
 */
export function toImapSearch(query: string, now = Date.now()): SearchObject {
  const q: SearchObject = {};
  const words: string[] = [];
  const days = (n: string, unit: string) => new Date(now - Number(n) * ({ d: 1, m: 30, y: 365 }[unit] ?? 1) * 86_400_000);
  for (const token of query.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? []) {
    const m = token.match(/^([a-z_]+):(.+)$/i);
    const value = m?.[2]?.replace(/^"|"$/g, "");
    switch (m?.[1]?.toLowerCase()) {
      case "from":
        q.from = value;
        break;
      case "to":
        q.to = value;
        break;
      case "cc":
        q.cc = value;
        break;
      case "subject":
        q.subject = value;
        break;
      case "is":
        if (value === "unread") q.seen = false;
        else if (value === "read") q.seen = true;
        else if (value === "starred") q.flagged = true;
        break;
      case "newer_than": {
        const d = value!.match(/^(\d+)([dmy])$/);
        if (d) q.since = days(d[1]!, d[2]!);
        break;
      }
      case "older_than": {
        const d = value!.match(/^(\d+)([dmy])$/);
        if (d) q.before = days(d[1]!, d[2]!);
        break;
      }
      case "after":
        q.since = new Date(value!.replace(/\//g, "-"));
        break;
      case "before":
        q.before = new Date(value!.replace(/\//g, "-"));
        break;
      case "in":
      case "label":
      case "category":
        break; // Gmail labels: no IMAP equivalent here (searches the inbox)
      default:
        words.push(token.replace(/^"|"$/g, ""));
    }
  }
  if (words.length) q.text = words.join(" ");
  if (!Object.keys(q).length) q.all = true;
  return q;
}
