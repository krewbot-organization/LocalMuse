// Gmail connected as an app, read by the server for mail/boxes.ts: what was sent, and a thread's mails. Composio's actions
// (docs.composio.dev/toolkits/gmail, read 2027-01-01) don't document their results, and cut a long one down to a sample. So a
// thread is found by its subject and read one mail at a time, and anything incomplete or unclear throws.
import { logger } from "../core/log.ts";
import { stripHtml } from "../files/html-text.ts";
import type { MailBox, ThreadMail } from "../mail/boxes.ts";
import { parseGmail, resultData } from "./mail-apps.ts";

const log = logger("gmail-app");

/** Why a thread wasn't used, in words of our own: the only ones that go to the log. */
class Unread extends Error {}

const MAX_LIST = 50;
const MAX_THREAD = 12;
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
  const readThread = async (threadId: string, mailId: string): Promise<ThreadMail[]> => {
    const first = await read(mailId);
    // Its words only: quotes, colons and brackets mean something in a search.
    const subject = first.subject.replace(/^(?:\s*\p{L}{1,4}\s?:)+/u, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); // prettier-ignore
    if (!subject) throw new Unread("a thread without a subject can't be looked up");
    const found = await list(`subject:(${subject}) newer_than:90d`);
    if (found.length >= MAX_LIST || found.some((m) => !m.id || !m.threadId)) throw new Unread("the thread couldn't be told from others");
    const ids = found.filter((m) => m.threadId === threadId && m.id !== mailId).map((m) => m.id!);
    if (ids.length >= MAX_THREAD) throw new Unread("the thread is too long");
    const mails = [first];
    for (const other of ids) mails.push(await read(other));
    return mails.filter((m) => !m.skip).map(({ subject: _, skip: __, ...m }) => m);
  };
  return {
    id,
    isFrom: (ref, threadId) => /^app:https:\/\/mail\.google\.com\/mail\/\S*#[^/\s]+\/([0-9a-z]+)$/i.exec(ref)?.[1] === threadId,
    ref: (threadId) => `app:https://mail.google.com/mail/#all/${threadId}`,
    since: async (folder, cursor) => {
      const next = String(now());
      if (!cursor) return { messages: [], cursor: next };
      const found = await list(`in:${folder} after:${Math.floor((Number(cursor) - OVERLAP_MS) / 1000)}`);
      const messages = found.flatMap((m) => {
        const at = Date.parse(m.arrived ?? m.date);
        return m.id && m.threadId && at ? [{ id: m.id, threadId: m.threadId, at }] : [];
      });
      return { messages, cursor: next };
    },
    thread: async (threadId, mailId) => {
      try {
        const mails = await readThread(threadId, mailId);
        log.info("read a thread", { whole: true, mails: mails.length });
        return mails;
      } catch (err) {
        log.info("read a thread", { whole: false, why: err instanceof Unread ? err.message : "the action failed" });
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

export function parseMail(data: unknown, id: string): ThreadMail & { subject: string; skip: boolean } {
  const m = findMail(data);
  const labels = m?.labelIds;
  if (!m || !Array.isArray(labels)) throw new Unread("Gmail's mail made no sense");
  const headers = rec(m.payload)?.headers;
  const header = (name: string) =>
    Array.isArray(headers) ? text(headers.map(rec).find((h) => text(h?.name)?.toLowerCase() === name)?.value) : undefined;
  const from = header("from") ?? text(m.sender) ?? text(m.from);
  const to = header("to") ?? text(m.to) ?? "";
  const when = m.internalDate ?? m.messageTimestamp;
  const at = typeof when === "number" || /^\d+$/.test(text(when) ?? "") ? Number(when) : Date.parse(text(when) ?? "");
  const files: string[] = [];
  const parts = { plain: [] as string[], html: [] as string[] };
  const walk = (p: Rec, depth = 0) => {
    const name = text(p.filename);
    if (name) return void files.push(name);
    const body = text(rec(p.body)?.data);
    const kind = text(p.mimeType)?.toLowerCase();
    // A text kept as an attachment because of its size.
    if (kind?.startsWith("text/") && !body && rec(p.body)?.attachmentId) throw new Unread("the mail's text isn't in the answer");
    if (body && kind === "text/plain") parts.plain.push(Buffer.from(body, "base64url").toString("utf8"));
    if (body && kind === "text/html") parts.html.push(stripHtml(Buffer.from(body, "base64url").toString("utf8")));
    if (depth < 10 && Array.isArray(p.parts)) for (const x of p.parts) if (rec(x)) walk(rec(x)!, depth + 1);
  };
  if (rec(m.payload)) walk(rec(m.payload)!);
  const body = parts.plain.join("\n") || parts.html.join("\n") || text(m.messageText);
  if (!from || !at || body === undefined) throw new Unread("Gmail's mail isn't complete");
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
  };
}
