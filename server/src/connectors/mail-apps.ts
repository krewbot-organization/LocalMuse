// Searching a mail app connected through Composio (Gmail, Outlook) for search_everywhere, by the server and never by
// the model: one read-only action per account, a few short lines back. The actions and their arguments are
// Composio's (docs.composio.dev/toolkits/gmail and /outlook, read 2026-12-25); their result fields aren't documented
// there, so the result is read tolerantly, and anything we can't make sense of is "unread" rather than "nothing".

import { stripHtml } from "../files/html-text.ts";
import { asData } from "./calendar-events.ts";

/** A mail an app found, as search_everywhere shows it. */
export interface AppMail {
  id?: string;
  threadId?: string;
  from: string;
  subject: string;
  date: string;
  /** When it reached the mailbox, where the result says so. */
  arrived?: string;
  snippet?: string;
}

interface Read {
  slug: string;
  args: Record<string, unknown>;
}

/** Per toolkit: the action that searches by the person's words, and the one that lists the newest inbox mail. */
export const MAIL_SEARCHES: Record<
  string,
  {
    /** The search's action (its permission is the account's read permission). */
    searchSlug: string;
    /** Undefined when nothing of the query is left for the app's search. */
    search: (query: string, max: number) => Read | undefined;
    newest: (days: number, max: number, now: number) => Read;
    parse: (data: unknown) => AppMail[] | undefined;
    /** One mail in full. */
    one?: (messageId: string) => Read;
  }
> = {
  gmail: {
    // Gmail's own search syntax, as mail_search takes it; verbose false is the fast metadata form.
    searchSlug: "GMAIL_FETCH_EMAILS",
    search: (query, max) => ({ slug: "GMAIL_FETCH_EMAILS", args: { query, max_results: max, verbose: false, include_payload: false } }),
    newest: (days, max, now) => ({
      slug: "GMAIL_FETCH_EMAILS",
      args: { query: `in:inbox after:${gmailDay(now - days * 86_400_000)}`, max_results: max, verbose: false, include_payload: false },
    }),
    parse: parseGmail,
    one: (id) => ({ slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { message_id: id, format: "full" } }),
  },
  outlook: {
    // KQL (Microsoft Search): the words as given, mail_search's date operators made KQL's, the others left out.
    searchSlug: "OUTLOOK_SEARCH_MESSAGES",
    search: (query, max) => {
      const kql = toKql(query);
      return kql ? { slug: "OUTLOOK_SEARCH_MESSAGES", args: { query: kql, size: max } } : undefined;
    },
    newest: (days, max, now) => ({
      slug: "OUTLOOK_QUERY_EMAILS",
      args: {
        filter: `receivedDateTime ge ${new Date(now - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z")}`,
        folder: "inbox",
        top: max,
        orderby: "receivedDateTime desc",
      },
    }),
    parse: parseOutlook,
  },
};

/** The action's name as KrewBot stores the app's tools (and its permissions): without the toolkit, lowercase. */
export const toolOf = (toolkit: string, slug: string) =>
  (slug.startsWith(`${toolkit.toUpperCase()}_`) ? slug.slice(toolkit.length + 1) : slug).toLowerCase();

/** Gmail's after: takes a day, YYYY/MM/DD (UTC). */
function gmailDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "/");
}

/**
 * mail_search's query for Outlook's KQL: newer_than:/older_than: (days, weeks, months, years) and after:/before:
 * (YYYY/MM/DD) as received>=/<; Gmail's in:, is:, label: and category: left out (KQL has no such words); the rest as
 * written (words, quotes, from:, to:, subject:, OR).
 */
export function toKql(query: string, now = Date.now()): string {
  const day = (n: number, unit: string) => {
    const days = n * ({ d: 1, w: 7, m: 30, y: 365 }[unit.toLowerCase()] ?? 1);
    return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  };
  return query
    .split(/\s+/)
    .map((t) => {
      const age = /^(newer|older)_than:(\d+)([dwmy])$/i.exec(t);
      if (age) return `received${age[1]!.toLowerCase() === "newer" ? ">=" : "<"}${day(Number(age[2]), age[3]!)}`;
      const on = /^(after|before):(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/i.exec(t);
      if (on)
        return `received${on[1]!.toLowerCase() === "after" ? ">=" : "<"}${on[2]}-${on[3]!.padStart(2, "0")}-${on[4]!.padStart(2, "0")}`;
      if (/^(in|is|label|category):/i.test(t)) return "";
      return t;
    })
    .filter(Boolean)
    .join(" ");
}

/** The result as data: an object, JSON text, or the sign-in client's note ending in the JSON of a sample. */
export function resultData(v: unknown): unknown {
  const d = asData(v);
  if (d !== undefined || typeof v !== "string") return d;
  const at = v.indexOf("{");
  return at >= 0 ? asData(v.slice(at)) : undefined;
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const first = (o: Record<string, unknown>, keys: string[]) => keys.map((k) => str(o[k])).find(Boolean);

/** The first list under one of these keys, anywhere in Composio's wrapping (data, response, results[0]…). */
function findList(v: unknown, keys: string[], depth = 0): unknown[] | undefined {
  if (depth > 6 || !v || typeof v !== "object") return undefined;
  if (Array.isArray(v)) {
    for (const x of v) {
      const r = findList(x, keys, depth + 1);
      if (r) return r;
    }
    return undefined;
  }
  const o = v as Record<string, unknown>;
  for (const k of keys) if (Array.isArray(o[k])) return o[k];
  for (const x of Object.values(o)) {
    const r = findList(x, keys, depth + 1);
    if (r) return r;
  }
  return undefined;
}

/** A date as ISO 8601: an ISO string as is, epoch milliseconds or seconds (a number or digits) made one. */
function isoDate(v: unknown): string | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{9,13}$/.test(v.trim()) ? Number(v) : undefined;
  if (n !== undefined) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  const s = str(v);
  return s && !Number.isNaN(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : s;
}

/** A Gmail message's header by name, from payload.headers when the result has them. */
function header(m: Record<string, unknown>, name: string): string | undefined {
  const headers = rec(m.payload)?.headers;
  if (!Array.isArray(headers)) return undefined;
  const h = headers.map(rec).find((x) => str(x?.name)?.toLowerCase() === name);
  return str(h?.value);
}

/** GMAIL_FETCH_EMAILS: a `messages` list; each message's fields in camelCase or snake_case, or in its headers. */
export function parseGmail(data: unknown): AppMail[] | undefined {
  const list = findList(data, ["messages", "emails"]);
  if (!list) return undefined;
  const out: AppMail[] = [];
  for (const item of list) {
    const m = rec(item);
    if (!m) return undefined;
    const preview = rec(m.preview);
    const from = first(m, ["sender", "from"]) ?? header(m, "from");
    const subject = first(m, ["subject"]) ?? str(preview?.subject) ?? header(m, "subject");
    const date = isoDate(m.messageTimestamp ?? m.message_timestamp ?? m.internalDate ?? m.date ?? header(m, "date"));
    const id = first(m, ["messageId", "message_id", "id"]);
    // A message with nothing to show it by is a shape we don't know.
    if (!from && !subject && !id) return undefined;
    const snippet = str(preview?.body) ?? first(m, ["snippet", "messageText", "message_text"]);
    out.push({
      ...(id ? { id } : {}),
      ...(first(m, ["threadId", "thread_id"]) ? { threadId: first(m, ["threadId", "thread_id"])! } : {}),
      from: from ?? "",
      subject: subject ?? "",
      date: date ?? "",
      ...(isoDate(m.internalDate) ? { arrived: isoDate(m.internalDate)! } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }
  return out;
}

/** Graph's `from`/`sender`: { emailAddress: { name, address } }, or a plain string. */
function graphFrom(v: unknown): string | undefined {
  const s = str(v);
  if (s) return s;
  const e = rec(rec(v)?.emailAddress);
  const name = str(e?.name);
  const address = str(e?.address);
  return name && address && name !== address ? `${name} <${address}>` : (address ?? name);
}

/**
 * Outlook (Microsoft Graph): a search's `hits`, each mail in its `resource`, or a message list's `value`; fields
 * subject, from, receivedDateTime, bodyPreview, id, conversationId.
 */
export function parseOutlook(data: unknown): AppMail[] | undefined {
  // A search answers in hit containers; one with no hits leaves its list out.
  const containers = findList(data, ["hitsContainers"]);
  const hits = containers ? containers.flatMap((c) => (Array.isArray(rec(c)?.hits) ? (rec(c)!.hits as unknown[]) : [])) : undefined;
  // A search hit carries the mail in `resource` and a summary of where the words are beside it.
  const list = hits
    ? hits.map((h) => ({ m: rec(rec(h)?.resource), summary: str(rec(h)?.summary) }))
    : findList(data, ["value", "messages"])?.map((x) => ({ m: rec(x), summary: undefined }));
  if (!list) return undefined;
  const out: AppMail[] = [];
  for (const { m, summary } of list) {
    if (!m) return undefined;
    const from = graphFrom(m.from) ?? graphFrom(m.sender);
    const subject = str(m.subject);
    const id = str(m.id);
    if (!from && !subject && !id) return undefined;
    const snippet = str(m.bodyPreview) ?? summary;
    out.push({
      ...(id ? { id } : {}),
      ...(str(m.conversationId) ? { threadId: str(m.conversationId)! } : {}),
      from: from ?? "",
      subject: subject ?? "",
      date: isoDate(m.receivedDateTime ?? m.sentDateTime) ?? "",
      ...(snippet ? { snippet } : {}),
    });
  }
  return out;
}

/**
 * Per toolkit: the action that gives one attachment of a mail (decided 2026-12-29, for saving it as a file). Composio
 * keeps the file and gives a link to it (`file.s3url`, docs.composio.dev/toolkits/gmail, read 2026-12-29); some answers
 * carry the bytes themselves (base64). Read tolerantly: `appFileOf`.
 */
export const MAIL_ATTACHMENTS: Record<
  string,
  { slug: string; args: (messageId: string, attachmentId: string, name: string) => Record<string, unknown> }
> = {
  gmail: {
    slug: "GMAIL_GET_ATTACHMENT",
    args: (messageId, attachmentId, name) => ({ message_id: messageId, attachment_id: attachmentId, file_name: name, user_id: "me" }),
  },
  outlook: {
    slug: "OUTLOOK_DOWNLOAD_OUTLOOK_ATTACHMENT",
    args: (messageId, attachmentId, name) => ({ message_id: messageId, attachment_id: attachmentId, file_name: name, user_id: "me" }),
  },
};

/** Where an attachment action's answer has the file: a link to it (https only), or its bytes; undefined when neither. */
export function appFileOf(data: unknown): { url: string } | { bytes: Buffer } | undefined {
  // Composio's own file link first (s3url), then another link; bytes only from a field that holds a file's content.
  const links: Record<"s3" | "other", string | undefined> = { s3: undefined, other: undefined };
  let b64: string | undefined;
  const walk = (v: unknown, depth: number) => {
    if (links.s3 || depth > 6) return;
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 5)) walk(x, depth + 1);
      return;
    }
    const o = rec(v);
    if (!o) return;
    for (const [k, x] of Object.entries(o)) {
      if (links.s3) return;
      const s = str(x);
      if (s && /^https:\/\//i.test(s) && /^(s3url|s3_url)$/i.test(k)) links.s3 = s;
      else if (s && /^https:\/\//i.test(s) && /^(url|download_url|downloadurl)$/i.test(k)) links.other ??= s;
      else if (
        s &&
        !b64 &&
        /^(contentbytes|content_bytes|file_content|base64)$/i.test(k) &&
        /^[A-Za-z0-9+/_-]{16,}=*$/.test(s.replace(/\s/g, ""))
      )
        b64 = s.replace(/\s/g, "");
      else walk(x, depth + 1);
    }
  };
  walk(resultData(data) ?? data, 0);
  const url = links.s3 ?? links.other;
  if (url) return { url };
  if (b64) return { bytes: Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64") };
  return undefined;
}

/** A file from an https link, at most `most` bytes, within a minute; no redirects. */
export async function fetchCapped(fetchFn: typeof fetch, url: string, most: number): Promise<{ data: Buffer } | { problem: string }> {
  try {
    if (!safeLink(url)) return { problem: "the file's link wasn't safe" };
    const res = await fetchFn(url, { signal: AbortSignal.timeout(60_000), redirect: "error" });
    if (!res.ok) return { problem: `the file couldn't be fetched (${res.status})` };
    if (!res.body) return { data: Buffer.alloc(0) };
    if (Number(res.headers.get("content-length") ?? 0) > most) {
      await res.body.cancel();
      return { problem: "big" };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > most) return { problem: "big" };
      chunks.push(Buffer.from(chunk));
    }
    return { data: Buffer.concat(chunks) };
  } catch (err) {
    return { problem: `the file couldn't be fetched (${err instanceof Error ? err.message : String(err)})` };
  }
}

/** An https link to a named host: not this machine, not an address (a file store is reached by its name). */
function safeLink(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  return (
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    host.includes(".") &&
    !/^\[|^[\d.]+$/.test(host) &&
    !/(^|\.)(localhost|local|internal|localdomain)$/.test(host)
  );
}

/** The first bytes files of a kind start with (a few common kinds; others aren't checked this way). */
const MAGIC: Record<string, (head: Buffer) => boolean> = {
  pdf: (h) => h.subarray(0, 1024).includes("%PDF-"),
  png: (h) => h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  jpeg: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  gif: (h) => h.subarray(0, 4).toString("latin1") === "GIF8",
  ...Object.fromEntries(
    ["zip", "docx", "xlsx", "pptx", "odt", "ods", "odp"].map((k) => [
      k,
      (h: Buffer) => h.subarray(0, 4).toString("latin1") === "PK\x03\x04",
    ]),
  ),
};
/** Kinds that are text, which may rightly start like a web page or data. */
const TEXT_KINDS = new Set(["html", "htm", "xml", "json", "txt", "csv", "tsv", "md", "svg", "ics", "eml", "vcf", "log"]);

/**
 * Why what an app gave for a file isn't that file (an error page, a message, the wrong kind), or undefined when it may
 * well be: checked before saving, so a wrong answer ends in a message rather than a broken file.
 */
export function notTheFile(name: string, data: Uint8Array): string | undefined {
  if (!data.length) return undefined;
  const head = Buffer.from(data.subarray(0, 2048));
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  if (!TEXT_KINDS.has(ext)) {
    const start = head
      .toString("latin1")
      .replace(/^\uFEFF/, "")
      .trimStart()
      .slice(0, 64)
      .toLowerCase();
    if (/^(<!doctype html|<html|<head|<body|<\?xml|\{\s*"|\[\s*[{"])/.test(start)) return "a web page or a message instead of the file";
  }
  const magic = MAGIC[ext];
  if (magic && !magic(head)) return `not a .${ext} file`;
  return undefined;
}

/** A mail's text wherever the result has it: its text fields, and the parts Gmail gives encoded (`body.data`). */
export function mailText(v: unknown, depth = 0): string {
  if (depth > 10 || !v || typeof v !== "object") return "";
  if (Array.isArray(v)) return v.map((x) => mailText(x, depth + 1)).join("\n");
  return Object.entries(v)
    .map(([k, x]) => {
      if (typeof x !== "string") return mailText(x, depth + 1);
      if (/^(messageText|message_text|snippet|body|text)$/.test(k)) return asText(x);
      return k === "data" && /^[\w-]{8,}={0,2}$/.test(x) ? asText(Buffer.from(x, "base64url").toString("utf8")) : "";
    })
    .join("\n");
}

/** HTML without its tags and styles; other text as it is. */
const asText = (s: string) => (/<(?:html|body|head|table|div|p|br|style|span|td)\b/i.test(s) ? stripHtml(s.slice(0, 2_000_000)) : s);
