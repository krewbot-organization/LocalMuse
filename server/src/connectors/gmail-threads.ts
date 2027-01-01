// Gmail connected as an app, read by the server for mail/boxes.ts: what was sent, and a thread's mails. Composio's actions
// (docs.composio.dev/toolkits/gmail, read 2027-01-01) don't document their results, and cut a long one down to a sample. So a
// thread is found by its subject and read one mail at a time, and anything incomplete or unclear throws.
import { logger } from "../core/log.ts";
import { stripHtml } from "../files/html-text.ts";
import { type MailBox, type ThreadMail, Unread, whyUnread } from "../mail/boxes.ts";
import { parseGmail, resultData } from "./mail-apps.ts";

const log = logger("gmail-app");

const MAX_LIST = 50;
const MAX_THREAD = 12;
/** Lists of new mail in one look; the finder keeps no more than that waiting either. */
const MAX_PAGES = 5;
/** Gmail may list a mail a little late: each look goes back over the last hour. */
const OVERLAP_MS = 3_600_000;

type Run = (slug: string, args: Record<string, unknown>) => Promise<unknown>;
type Rec = Record<string, unknown>;

export function gmailBox(id: string, run: Run, now: () => number): MailBox {
  const list = async (query: string) => {
    const data = whole(await run("GMAIL_FETCH_EMAILS", { query, max_results: MAX_LIST, verbose: false, include_payload: false }));
    const found = parseGmail(data);
    if (!found) throw new Unread("Gmail's answer made no sense");
    return found;
  };
  const read = async (messageId: string) =>
    parseMail(whole(await run("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: messageId, format: "full" })), messageId);
  const readThread = async (threadId: string, mailId: string, anywhere = false): Promise<ThreadMail[]> => {
    const first = await read(mailId);
    // Its words only: quotes, colons and brackets mean something in a search.
    const subject = first.subject.replace(/^(?:\s*\p{L}{1,4}\s?:)+/u, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); // prettier-ignore
    if (!subject) throw new Unread("a thread without a subject can't be looked up");
    const found = await list(`subject:(${subject}) newer_than:90d`);
    if (found.length >= MAX_LIST || found.some((m) => !m.id || !m.threadId)) throw new Unread("the thread couldn't be told from others");
    const ids = found.filter((m) => m.threadId === threadId && m.id !== mailId).map((m) => m.id!);
    if (ids.length >= MAX_THREAD) throw new Unread("the thread is too long");
    if (!found.some((m) => m.id === mailId)) throw new Unread("the search doesn't find the thread");
    const mails = [first];
    for (const other of ids) mails.push(await read(other));
    // A mail that answers one that isn't here: an old one, one with another subject, one that was deleted.
    // What the thread's first mail here answers was before the person was in it.
    const here = new Set([...mails.map((m) => m.messageId), ...mails.filter((m) => m.id === threadId).flatMap((m) => m.answers)]);
    if (mails.some((m) => m.answers.some((a) => !here.has(a)))) throw new Unread("a mail of the thread is missing");
    // An archived mail may have no labels. This one was sent or is in the inbox, so it has: otherwise they'd be elsewhere.
    if (!first.labelled && !anywhere) throw new Unread("the mails have no labels");
    return mails.filter((m) => !m.skip).map(({ id, from, to, at, body, files, sent }) => ({ id, from, to, at, body, files, sent }));
  };
  return {
    id,
    isFrom: (ref, threadId) => /^app:https:\/\/mail\.google\.com\/mail\/\S*#[^/\s]+\/([0-9a-z]+)$/i.exec(ref)?.[1] === threadId,
    ref: (threadId) => `app:https://mail.google.com/mail/#all/${threadId}`,
    since: async (folder, cursor) => {
      const next = String(now());
      if (!cursor) return { messages: [], cursor: next };
      const query = `in:${folder} after:${Math.floor((Number(cursor) - OVERLAP_MS) / 1000)}`;
      const all = new Map<string, { id: string; threadId: string; at: number; starts: boolean }>();
      // The newest come first: a full list goes on before its oldest.
      for (let page = 0, before = ""; page < MAX_PAGES; page++) {
        const found = await list(query + before);
        const size = all.size;
        let oldest = Infinity;
        for (const m of found) {
          const at = Date.parse(m.arrived ?? m.date) || undefined;
          if (at) oldest = Math.min(oldest, at);
          if (m.id && m.threadId) all.set(m.id, { id: m.id, threadId: m.threadId, at: at ?? now(), starts: m.id === m.threadId });
        }
        if (found.length < MAX_LIST || all.size === size || oldest === Infinity) break;
        before = ` before:${Math.floor(oldest / 1000) + 1}`;
      }
      return { messages: [...all.values()], cursor: next };
    },
    search: async (query) => {
      const found = await list(query);
      if (found.length >= MAX_LIST) throw new Unread("not all mail could be searched");
      return found.map((m) => {
        const at = Date.parse(m.arrived ?? m.date);
        if (!m.id || !m.threadId || !at) throw new Unread("Gmail's answer isn't complete");
        return { id: m.id, threadId: m.threadId, at, subject: m.subject };
      });
    },
    thread: async (threadId, mailId, anywhere) => {
      try {
        const mails = await readThread(threadId, mailId, anywhere);
        log.info("read a thread", { whole: true, mails: mails.length });
        return mails;
      } catch (err) {
        log.info("read a thread", { whole: false, why: whyUnread(err) });
        throw err;
      }
    },
  };
}
/** The result, unless Composio sent only a sample of it. */
function whole(raw: unknown): unknown {
  const data = resultData(raw);
  if (data === undefined || holds(data, "data_preview")) throw new Unread("Gmail's answer came cut");
  return data;
}

const rec = (v: unknown): Rec | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);

const holds = (v: unknown, key: string, depth = 0): boolean => {
  const o = rec(v);
  return !!o && depth < 4 && (key in o || Object.values(o).some((x) => holds(x, key, depth + 1)));
};

/** The mail itself in Composio's wrapping (data, response_data, …): Gmail's own shape (`payload`) or Composio's (`messageText`). */
function findMail(v: unknown, depth = 0): Rec | undefined {
  const o = rec(v);
  if (!o || depth > 5) return undefined;
  if (rec(o.payload) || typeof o.messageText === "string") return o;
  for (const x of Object.values(o)) {
    const found = findMail(x, depth + 1);
    if (found) return found;
  }
  return undefined;
}

interface GmailMail extends ThreadMail {
  subject: string;
  /** A draft, or in Spam or Trash. */
  skip: boolean;
  labelled: boolean;
  messageId: string;
  /** The Message-IDs of the mails it answers. */
  answers: string[];
}

export function parseMail(data: unknown, id: string): GmailMail {
  const m = findMail(data);
  if (!m) throw new Unread("Gmail's mail made no sense");
  const payload = rec(m.payload);
  // Gmail leaves them out for a mail that has none; a sent one always has one.
  const labels = Array.isArray(m.labelIds) ? m.labelIds : [];
  const header = (name: string, of = payload) =>
    Array.isArray(of?.headers) ? text(of.headers.map(rec).find((h) => text(h?.name)?.toLowerCase() === name)?.value) : undefined;
  const from = header("from") ?? text(m.sender) ?? text(m.from);
  const to = header("to") ?? text(m.to) ?? "";
  const when = m.internalDate ?? m.messageTimestamp;
  const at = typeof when === "number" || /^\d+$/.test(text(when) ?? "") ? Number(when) : Date.parse(text(when) ?? "");
  const files: string[] = [];
  /** The text as a mail app shows it: of two forms of one text the plain one, and of several parts all. */
  const textIn = (p: Rec, depth = 0): string => {
    const name = text(p.filename);
    const kind = text(p.mimeType)?.toLowerCase() ?? "";
    // A picture in the text, such as a signature's logo, is no file.
    if (name && kind.startsWith("image/") && header("content-id", p) && !/^\s*attachment/i.test(header("content-disposition", p) ?? "")) return ""; // prettier-ignore
    // A forwarded mail's text isn't the writer's.
    if (name || kind.startsWith("message/")) return (files.push(name || "mail"), "");
    const body = text(rec(p.body)?.data);
    // A text kept as an attachment because of its size.
    if (kind.startsWith("text/") && !body && rec(p.body)?.attachmentId) throw new Unread("the mail's text isn't in the answer");
    if (body && /^text\/(?:plain|html)$/.test(kind)) {
      const words = Buffer.from(body, "base64url").toString("utf8");
      if (words.includes("\uFFFD")) throw new Unread("the mail's text isn't readable");
      return kind === "text/html" ? stripHtml(words) : words;
    }
    if (depth >= 10 || !Array.isArray(p.parts)) return "";
    const texts = p.parts.flatMap((x) => (rec(x) ? [textIn(rec(x)!, depth + 1)] : [])).filter((t) => t.trim());
    return kind === "multipart/alternative" ? (texts[0] ?? "") : texts.join("\n");
  };
  const words = (payload ? textIn(payload) : "") || text(m.messageText);
  // Only a photo is a mail too.
  const body = words ?? (files.length ? "" : undefined);
  if (!from || !at || body === undefined) throw new Unread("Gmail's mail isn't complete");
  const ids = (name: string) => header(name)?.match(/<[^<>\s]+>/g) ?? [];
  return {
    id,
    from,
    to,
    at,
    body,
    files,
    sent: labels.includes("SENT"),
    subject: header("subject") ?? text(m.subject) ?? "",
    skip: labels.some((l) => l === "DRAFT" || l === "TRASH" || l === "SPAM"),
    labelled: labels.length > 0,
    messageId: ids("message-id")[0] ?? "",
    answers: [...ids("references"), ...ids("in-reply-to")],
  };
}
