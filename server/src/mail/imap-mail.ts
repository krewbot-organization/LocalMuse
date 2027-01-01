// Mail over IMAP and SMTP (decisions of 2026-11-08). One connection per
// call, logged out after; a search or a thread goes through every folder on its one (folder-walk.ts). Threads are
// the chain of Message-IDs (In-Reply-To/References): a thread's id is the Message-ID of its first message. Message
// ids are "<mailbox>:<uid>".
import { ImapFlow, type FetchMessageObject, type MessageStructureObject, type SearchObject } from "imapflow";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { FolderWalk, inTurn, LIMITS, type Limits } from "./folder-walk.ts";
import {
  AccountApiError,
  type FileSearch,
  type Found,
  LATE_TEXT,
  type MailFile,
  type MailMessage,
  type MailSummary,
  type OpenedFile,
  type OutgoingMail,
  type SavedFileData,
  type SinceMail,
} from "./types.ts";
import type { ServerConfig } from "./presets.ts";
import { fileText, type FileText } from "../files/file-text.ts";
import { stripHtml } from "../files/html-text.ts";
import { wholeWordFirst } from "../search/search-words.ts";
import { FILE_DAYS, FILE_LIMITS, type FilePart, fileTexts, filesOf, matchIn } from "./mail-files.ts";

export interface MailLogin {
  email: string;
  username: string;
  imapUsername?: string;
  password: string;
  servers: ServerConfig;
}

export class MailCheckError extends Error {
  constructor(
    message: string,
    readonly rejected = false,
  ) {
    super(message);
  }
}

const SNIPPET = 200;
/** Of a folder's matches, the newest this many are read: "is:read" in a big folder matches all of it. */
const NEWEST = 500;
/** When more match, the dates of this many are compared, asked for in parts: a server refuses a very long command. */
const DATED = FILE_LIMITS.dated;
const PART = 500;
/** Of each message, this much is read for a search's first words: with the matches themselves when they're at most FEW. */
const FIRST = 4_000;
const FEW = 30;
/** Where a mail's text usually is: alone or beside its HTML, and with attachments. */
const USUAL = ["1", "1.1"];
/** Of a mail's own text, this much is looked through for words its file doesn't have. */
const BODY = 1_000_000;
/** Mails asked at once which files they have. */
const SHAPES = 200;

interface FileHit {
  m: FetchMessageObject;
  box: string;
  file: FilePart;
}

/** A mail a search or a thread found, before its text is read. */
interface Hit {
  box: string;
  uid: number;
  at: number;
  mail: Omit<MailSummary, "snippet">;
  cc: string;
  messageId: string;
  /** Its first words, when they came with it. */
  first?: string;
}

/**
 * A folder named like the trash, junk or another special one, or someone else's (shared, public): in any of the
 * languages mail servers name them in. Used where a server doesn't flag it.
 */
export const specialByName = (path: string) =>
  /trash|junk|spam|\bbin\b|deleted|gelöscht|papierkorb|corbeille|pourriel|indésirable|supprim|papelera|eliminad|basura|cestino|eliminat|indesiderat|prullenbak|verwijderd|lixo|lixeira|exclu[ií]d|ongewenst|sent|drafts?\b|outbox|entwürfe|gesendet|envoy|brouillon|enviad|borrador|shared|public|other users|^#|^user\//i.test(
    path,
  );

export class ImapMail {
  constructor(
    private readonly login: MailLogin,
    private readonly limits: Limits = LIMITS,
    private readonly fileLimits = FILE_LIMITS,
  ) {}

  private client(): ImapFlow {
    const { imap } = this.login.servers;
    const c = new ImapFlow({
      host: imap.host,
      port: imap.port,
      secure: imap.secure,
      // Never a login in the clear (security audit 2026-12-03, #13/#23): without TLS from the start, STARTTLS or fail.
      ...(imap.secure ? {} : { doSTARTTLS: true }),
      auth: { user: this.login.imapUsername ?? this.login.username, pass: this.login.password },
      logger: false,
    });
    // A connection that breaks rejects what runs on it; the event itself, unheard, would end the server.
    c.on("error", () => {});
    return c;
  }

  private async session<T>(run: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = this.client();
    await c.connect();
    try {
      return await run(c);
    } finally {
      await c.logout().catch(() => c.close());
    }
  }

  /** Checks that the login works (IMAP and SMTP). */
  async verify(): Promise<void> {
    let connected = false;
    try {
      await this.session(async (c) => {
        connected = true;
        if (!(await c.status("INBOX", { messages: true }))) throw new Error("Missing INBOX status");
      });
    } catch (e) {
      if (connected) throw new MailCheckError("Signed in, but the incoming mail server could not open INBOX.");
      if (
        e instanceof Error &&
        "authenticationFailed" in e &&
        e.authenticationFailed === true &&
        (!("serverResponseCode" in e) || !e.serverResponseCode || e.serverResponseCode === "AUTHENTICATIONFAILED")
      )
        throw new MailCheckError("The incoming mail server (IMAP) rejected the login.", true);
      throw new MailCheckError("Couldn't sign in to incoming mail (IMAP). Check the server connection and try again.");
    }
    try {
      await this.transport().verify();
    } catch {
      throw new MailCheckError("Incoming mail works, but outgoing mail (SMTP) verification failed.");
    }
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

  /** Runs `run` over the account's folders, on one connection; those asked meanwhile wait their turn. */
  private walk<T>(run: (w: FolderWalk) => Promise<T>): Promise<T> {
    const { username, servers } = this.login;
    return inTurn(`${username}@${servers.imap.host}:${servers.imap.port}`, async () => {
      const w = new FolderWalk(() => this.client(), this.limits);
      try {
        return await run(w);
      } finally {
        await w.close();
      }
    });
  }

  /**
   * The mails in these folders that match `search`, newest first, and the folders that couldn't be searched. A mail in
   * more than one (a copy; All Mail holds them all) is found once, in the first of them that isn't All Mail.
   */
  private async find(w: FolderWalk, paths: string[], all: string | undefined, search: SearchObject, words = false) {
    // Which copy counts: the one in the first folder, All Mail last.
    const rank = (box: string) => (box === all ? paths.length : paths.indexOf(box));
    const found = new Map<string, Hit>();
    let over = false;
    const missed = await w.each(paths, async (c, box) => {
      // Drafts are in All Mail too.
      const got = await c.search(box === all ? { ...search, draft: false } : search, { uid: true });
      if (!got) throw new Error("The search failed");
      if (!got.length) return;
      let uids = got;
      if (uids.length > NEWEST) {
        over = true;
        uids = (await this.byArrival(c, uids)).slice(0, NEWEST).map((m) => m.uid);
      }
      const fields = {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        headers: ["references", "in-reply-to"],
      };
      const get = (more: object) => c.fetchAll(uids.join(","), { ...fields, ...more }, { uid: true });
      const few = words && uids.length <= FEW;
      // A server may refuse it all for one mail that has no such part: then the words are asked for after (firstWords).
      const mails = few ? await get({ bodyStructure: true, bodyParts: firstOf(USUAL) }).catch(() => get({})) : await get({});
      for (const m of mails) {
        const mail = summary(box, m);
        const messageId = m.envelope?.messageId ?? "";
        const key = messageId || (mail.date ? `${mail.date} ${mail.from} ${mail.subject}` : mail.id);
        const had = found.get(key);
        if (had && rank(had.box) <= rank(box)) continue;
        found.set(key, {
          box,
          uid: m.uid,
          at: Date.parse(mail.date) || 0,
          mail,
          cc: addresses(m.envelope?.cc),
          messageId,
          first: firstText(m),
        });
      }
    });
    return { hits: [...found.values()].sort((a, b) => b.at - a.at), missed, over };
  }

  /** The last DATED of these mails with when they arrived, newest first. */
  private async byArrival(c: ImapFlow, uids: number[]): Promise<Array<{ uid: number; at: number }>> {
    const last = uids.slice(-DATED);
    const dated: FetchMessageObject[] = [];
    for (let i = 0; i < last.length; i += PART)
      dated.push(...(await c.fetchAll(last.slice(i, i + PART).join(","), { uid: true, internalDate: true }, { uid: true })));
    return dated.map((m) => ({ uid: m.uid, at: new Date(m.internalDate ?? 0).getTime() })).sort((a, b) => b.at - a.at);
  }

  /** The first words of these mails, those that didn't come with them, by id: a command a folder, and one for each place it has them in. */
  private async firstWords(w: FolderWalk, hits: Hit[]): Promise<Map<string, string>> {
    const texts = new Map(hits.flatMap((h) => (h.first === undefined ? [] : [[h.mail.id, h.first] as const])));
    const rest = hits.filter((h) => h.first === undefined);
    const visit = async (c: ImapFlow, box: string) => {
      const uids = rest.filter((h) => h.box === box).map((h) => h.uid);
      const mails = await c.fetchAll(uids.join(","), { uid: true, bodyStructure: true }, { uid: true });
      const structure = new Map(mails.map((m) => [m.uid, m.bodyStructure]));
      // Each part only of the mails that have it.
      const byPart = Map.groupBy(mails, (m) => (m.bodyStructure && textPart(m.bodyStructure)?.part) ?? "1");
      for (const [part, some] of byPart)
        for (const m of await c.fetchAll(some.map((s) => s.uid).join(","), { uid: true, bodyParts: firstOf([part]) }, { uid: true }))
          texts.set(`${box}:${m.uid}`, firstText({ ...m, bodyStructure: structure.get(m.uid) }) ?? "");
    };
    if (rest.length) await w.each([...new Set(rest.map((h) => h.box))], visit, () => 1);
    return texts;
  }

  /** The text and the files of each of these mails, by id, in their order; none for one that didn't come in time. */
  private async texts(
    w: FolderWalk,
    hits: Array<Pick<Hit, "box" | "uid">>,
    maxBytes?: number,
  ): Promise<Map<string, { body: string; files: MailFile[] }>> {
    const texts = new Map<string, { body: string; files: MailFile[] }>();
    const visit = async (c: ImapFlow, box: string) => {
      const uids = hits.filter((h) => h.box === box).map((h) => h.uid);
      const mails = await c.fetchAll(uids.join(","), { uid: true, bodyStructure: true }, { uid: true });
      for (const m of mails.sort((a, b) => uids.indexOf(a.uid) - uids.indexOf(b.uid)))
        texts.set(`${box}:${m.uid}`, { body: await this.text(c, m, maxBytes, !!maxBytes), files: files(m) });
    };
    await w.each([...new Set(hits.map((h) => h.box))], visit, () => 1);
    return texts;
  }

  /**
   * In every folder but Trash, Junk and Drafts (folder-walk.ts), or the Inbox only with "in:inbox"; newest first, the
   * limit after all are put together. More than the limit: those with a word of the query whole in their sender or
   * subject first, and how many more matched.
   */
  async searchMail(query: string, max: number): Promise<Found<MailSummary>> {
    return this.walk(async (w) => {
      const { paths, all } = await w.folders();
      const { hits, missed, over } = await this.find(
        w,
        /(^|\s)in:inbox(\s|$)/i.test(query) ? ["INBOX"] : paths,
        all,
        toImapSearch(query),
        true,
      );
      const ranked = hits.length > max ? wholeWordFirst(hits, query, (h) => `${h.mail.from}\n${h.mail.subject}`) : hits;
      const top = ranked.slice(0, max);
      // A mail whose text doesn't come in time is still found: without its first words.
      w.allow(this.limits.texts);
      const texts = await this.firstWords(w, top);
      return {
        messages: top.map((h) => ({ ...h.mail, snippet: snippet(texts.get(h.mail.id) ?? "") })),
        unsearched: missed,
        ...(hits.length > top.length ? { more: hits.length - top.length, ...(over ? { moreAtLeast: true } : {}) } : {}),
      };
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
      { uid: true, envelope: true, flags: true, internalDate: true, bodyStructure: true, headers: ["references", "in-reply-to"] },
      { uid: true },
    );
    const out: MailSummary[] = [];
    for (const m of msgs) {
      const text = await this.text(c, m, 4_000);
      out.push({ ...summary(box, m), snippet: snippet(text) });
    }
    return out;
  }

  /** The message's plain text (or its HTML with the tags stripped). */
  private async text(c: ImapFlow, m: FetchMessageObject, maxBytes?: number, needed = false): Promise<string> {
    const part = m.bodyStructure && textPart(m.bodyStructure);
    if (!part) return "";
    const dl = await c.download(String(m.uid), part.part ?? "1", { uid: true, ...(maxBytes ? { maxBytes } : {}) });
    if (!("content" in dl) || !dl.content) {
      if (needed) throw new Error("The text didn't come");
      return "";
    }
    const chunks: Buffer[] = [];
    for await (const chunk of dl.content) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    return part.type === "text/html" ? stripHtml(raw) : raw;
  }

  /**
   * A thread's mails, newest first, without their text. `near`: the Inbox and Sent, and the other folders only when it
   * isn't there and `far`.
   */
  private async thread(w: FolderWalk, threadId: string, near: boolean, far = true) {
    const search: SearchObject = {
      or: [{ header: { "message-id": threadId } }, { header: { references: threadId } }, { header: { "in-reply-to": threadId } }],
    };
    const { paths, sent, all } = await w.folders();
    const close = near ? ["INBOX", ...(sent ? [sent] : [])] : [];
    let { hits, missed } = await this.find(w, close, all, search);
    if (!hits.length && far) {
      const rest = await this.find(
        w,
        paths.filter((p) => !close.includes(p)),
        all,
        search,
      );
      hits = rest.hits;
      missed = [...missed, ...rest.missed];
    }
    if (hits.length) return { hits, missed };
    if (!missed.length) throw new AccountApiError(404, "No such thread");
    throw new AccountApiError(504, `The thread isn't in the folders searched. ${notSearched(missed)}`);
  }

  /** Oldest first, from the same folders as a search. With `messageId`, only that message's text is read. */
  async readThread(threadId: string, messageId?: string): Promise<Found<MailMessage>> {
    return this.walk(async (w) => {
      const { hits, missed } = await this.thread(w, threadId, false);
      const wanted = messageId ? hits.filter((h) => h.mail.id === messageId) : hits;
      w.allow(this.limits.thread);
      const texts = await this.texts(w, wanted);
      if (wanted.length && !texts.size)
        throw new AccountApiError(504, "The mail server took too long to send the text, or failed: try again");
      const messages = [...hits].reverse().map((h) => {
        const { body, files } = texts.get(h.mail.id) ?? {
          body: LATE_TEXT,
          files: [],
        };
        return { ...h.mail, snippet: snippet(body), cc: h.cc, messageIdHeader: h.messageId, body, files };
      });
      return { messages, unsearched: missed };
    });
  }

  async threadInfo(threadId: string): Promise<{ from: string; subject: string; threadId: string }> {
    // An id that isn't a Message-ID ("<…>") is most likely another app's: not worth looking in every folder for.
    const { hits } = await this.walk((w) => this.thread(w, threadId, true, threadId.startsWith("<")));
    return { from: hits[0]!.mail.from, subject: hits.at(-1)!.mail.subject, threadId: hits.at(-1)!.mail.threadId };
  }

  /** Looks inside the files of the mails that fit the query's sender, dates and so on, newest first, one at a time. */
  async searchFiles(query: string, max: number, share = 1): Promise<FileSearch | undefined> {
    const { q: search, words: groups } = parseQuery(query, Date.now());
    // Files are matched by plain words, all of them; "a OR b" alternatives don't narrow which files (any may hold one).
    const words = groups.flatMap((g) => (g.length === 1 && "text" in g[0]! ? [String(g[0]!.text)] : []));
    if (!words.length) return undefined;
    const limits = this.fileLimits;
    const most = { files: Math.max(1, Math.floor(limits.files / share)), bytes: limits.bytes / share };
    const biggest = Math.min(limits.searchFile, most.bytes);
    return this.walk(async (w) => {
      const end = Date.now() + limits.searchMs;
      const out: FileSearch = { matches: [], looked: 0, unread: [], partly: [], others: 0, unsearched: [] };
      const since = search.since || search.before ? undefined : new Date(Date.now() - FILE_DAYS * 86_400_000);
      // Everything that arrived after this was looked at.
      let back = since?.getTime() ?? 0;
      w.allow(Math.min(limits.findMs, limits.searchMs));
      const { paths, all } = await w.folders();
      const found: Array<FileHit & { at: number }> = [];
      const boxes = /(^|\s)in:inbox(\s|$)/i.test(query) ? ["INBOX"] : paths;
      out.unsearched = await w.each(boxes, async (c, box) => {
        const wanted = { ...search, ...(since ? { since } : {}), ...(box === all ? { draft: false } : {}) };
        const { uids, from } = await this.newest(c, wanted);
        back = Math.max(back, from);
        const mails = await this.byArrival(c, uids);
        let [readable, bytes] = [0, 0];
        for (let i = 0; i < mails.length; i += SHAPES) {
          const some = new Map(mails.slice(i, i + SHAPES).map((m) => [m.uid, m.at]));
          const fields = {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
            bodyStructure: true,
            headers: ["references", "in-reply-to"],
          };
          for (const m of await c.fetchAll([...some.keys()].join(","), fields, { uid: true })) {
            for (const file of files(m)) {
              found.push({ m, box, file, at: some.get(m.uid) ?? 0 });
              if (file.kind && file.size <= biggest) [readable, bytes] = [readable + 1, bytes + file.size];
            }
          }
          // More than can be read is found here: what's older in this folder doesn't matter.
          if ((readable >= most.files || bytes >= most.bytes) && i + SHAPES < mails.length) {
            back = Math.max(back, Math.min(...some.values()));
            break;
          }
        }
      });
      found.sort((a, b) => b.at - a.at || a.file.number - b.file.number);
      const seen = new Set<string>();
      let bytes = 0;
      for (const { m, box, file, at } of found) {
        if (at < back) break;
        // A copy in another folder.
        const key = `${m.envelope?.messageId ?? `${box}:${m.uid}`} ${file.part} ${file.size} ${file.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!file.kind) {
          out.others++;
          continue;
        }
        const over = Date.now() >= end - 200;
        if (over || out.matches.length >= max || out.looked + out.unread.length >= most.files) {
          if (over) out.slow = true;
          back = at;
          break;
        }
        const unread = (problem: OpenedFile["problem"]) => out.unread.push({ ...shown(file), problem });
        if (file.size > biggest) {
          unread("big");
          continue;
        }
        if ((bytes += file.size) > most.bytes) {
          back = at;
          break;
        }
        const got = await this.readFile(w, box, m, file, { end, ms: limits.searchFileMs, most: biggest });
        if (got.text === undefined) {
          // Not the file's doing when there was no time left for it.
          if ((got.problem === "slow" || got.problem === "failed") && Date.now() >= end - 200) {
            out.slow = true;
            back = at;
            break;
          }
          unread(got.problem);
          if (got.problem !== "memory") continue;
          // Then the others won't be read either, and each would wait.
          back = at;
          break;
        }
        const mail = summary(box, m);
        const match = await matchIn({ name: file.name, text: got.text }, words, `${mail.subject} ${mail.from} ${mail.to}`, async () => {
          w.allow(Math.min(end - Date.now(), limits.searchFileMs));
          return (await this.texts(w, [{ box, uid: m.uid }], BODY)).get(mail.id)?.body;
        });
        if (match === "unsure") {
          unread("mail");
          continue;
        }
        out.looked++;
        if (got.cut || got.blank) out.partly.push({ ...shown(file), ...got, text: undefined });
        if (match) out.matches.push({ mail, file: shown(file), line: match.line });
      }
      return { ...out, ...(back ? { back: new Date(back).toISOString() } : {}) };
    });
  }

  /**
   * The mails that match, at most the DATED newest by when they arrived, and since when these are all of them (0: all
   * that match). A folder's own order is when mails were put there, so for more, the server is asked by date.
   */
  private async newest(c: ImapFlow, search: SearchObject): Promise<{ uids: number[]; from: number }> {
    const ask = async (more: SearchObject) => {
      const uids = await c.search(Object.keys({ ...search, ...more }).length ? { ...search, ...more } : { all: true }, { uid: true });
      if (!uids) throw new Error("The search failed");
      return uids;
    };
    const uids = await ask({});
    if (uids.length <= this.fileLimits.dated) return { uids, from: 0 };
    // Halving how far back until some fit, and not none: years without mail may lie between.
    const until = Math.min(search.before ? new Date(search.before).getTime() : Infinity, Date.now());
    let [none, many] = [0, search.since ? until - new Date(search.since).getTime() : 7_300 * 86_400_000];
    for (let i = 0; i < 14 && many - none > 86_400_000; i++) {
      const back = (none + many) / 2;
      // So many in a day or two: nothing could be said of what was left out.
      if (back < 2 * 86_400_000) break;
      const some = await ask({ since: new Date(until - back) });
      // A day later than asked: servers cut days by their own clock.
      if (some.length && some.length <= this.fileLimits.dated) return { uids: some, from: until - back + 86_400_000 };
      if (some.length) many = back;
      else none = back;
    }
    throw new Error("Too many mails");
  }

  /** A mail's file by its number (`files` of readThread). */
  async openFile(messageId: string, number: number): Promise<OpenedFile> {
    return this.walk(async (w) => {
      const end = Date.now() + this.fileLimits.openMs;
      const { box, m, file } = await this.findFile(w, messageId, number);
      if (!file.kind) return { ...shown(file), problem: "type" };
      if (file.size > this.fileLimits.openFile) return { ...shown(file), problem: "big" };
      return {
        ...shown(file),
        ...(await this.readFile(w, box, m, file, { end, ms: this.fileLimits.openMs, most: this.fileLimits.openFile })),
      };
    });
  }

  /** A mail's file by its number, as it is (any type): its bytes, or why there are none. At most `most` bytes. */
  async downloadFile(messageId: string, number: number, most: number): Promise<SavedFileData> {
    return this.walk(async (w) => {
      const end = Date.now() + this.fileLimits.openMs;
      const { box, m, file } = await this.findFile(w, messageId, number);
      if (file.size > most) return { file: shown(file), problem: "big" };
      w.allow(end - Date.now());
      const got = await this.download(w, box, m, file, most);
      return "data" in got ? { file: shown(file), data: got.data } : { file: shown(file), problem: got.problem };
    });
  }

  private async findFile(
    w: FolderWalk,
    messageId: string,
    number: number,
  ): Promise<{ box: string; m: FetchMessageObject; file: FilePart }> {
    const { box, uid } = parseId(messageId);
    w.allow(this.fileLimits.openMs);
    let m: FetchMessageObject | false = false;
    const missed = await w.each(
      [box],
      async (c) => {
        m = await c.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
      },
      () => 1,
    );
    if (missed.length) throw new AccountApiError(504, "The mail server took too long, or failed: try again");
    const list = m ? files(m) : undefined;
    if (!m || !list) throw new AccountApiError(404, `No message ${messageId}`);
    const file = list.find((f) => f.number === number);
    if (!file)
      throw new AccountApiError(
        404,
        list.length ? `That message has ${list.length} file(s): give a number from 1 to ${list.length}` : "That message has no files",
      );
    return { box, m, file };
  }

  /** One file's bytes, downloaded into memory; "big" past `most` (the size the server gave needn't be true). */
  private async download(
    w: FolderWalk,
    box: string,
    m: FetchMessageObject,
    file: FilePart,
    most: number,
  ): Promise<{ data: Buffer } | { problem: "big" | "failed" }> {
    let data: Buffer | undefined;
    let big = false;
    const get = async (c: ImapFlow) => {
      const dl = await c.download(String(m.uid), file.part, { uid: true, chunkSize: 4 * 1024 * 1024 });
      if (!("content" in dl) || !dl.content) throw new Error("No such file");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of dl.content) {
        chunks.push(chunk as Buffer);
        if ((size += (chunk as Buffer).length) > most) {
          big = true;
          return;
        }
      }
      data = Buffer.concat(chunks);
    };
    const missed = await w.each([box], get, () => 1);
    if (big) return { problem: "big" };
    if (missed.length || !data) return { problem: "failed" };
    return { data };
  }

  /** One file's text, from the last hour's or read now: downloaded into memory and given to the reader's process. */
  private async readFile(
    w: FolderWalk,
    box: string,
    m: FetchMessageObject,
    file: FilePart,
    { end, ms, most }: { end: number; ms: number; most: number },
  ): Promise<FileText> {
    const key = `${this.login.email} ${box}:${m.uid} ${file.part} ${file.size} ${file.name}`;
    const had = fileTexts.get(key);
    // Too slow or too much for a search isn't so when it's to be opened.
    if (had && ((had.problem !== "slow" && had.problem !== "hungry") || ms < this.fileLimits.openMs)) return had;
    w.allow(end - Date.now());
    const fetched = await this.download(w, box, m, file, most);
    if (!("data" in fetched)) return { problem: fetched.problem };
    const { data } = fetched;
    const got = await fileText(data, file.kind!, ms, end);
    // Slow because little time was left says nothing about the file.
    if (got.problem !== "slow" || Date.now() < end - 200) fileTexts.set(key, got);
    return got;
  }

  private async build(mail: OutgoingMail): Promise<{ raw: Buffer; envelope: { from: string; to: string[] } }> {
    let subject = mail.subject ?? "";
    let inReplyTo: string | undefined;
    if (mail.threadId) {
      const last = await this.walk(async (w) => (await this.thread(w, mail.threadId!, true)).hits[0]);
      if (last) {
        if (!subject) subject = /^re:/i.test(last.mail.subject) ? last.mail.subject : `Re: ${last.mail.subject}`;
        inReplyTo = last.messageId || undefined;
      }
    }
    const raw = await new MailComposer({
      from: this.login.email,
      to: mail.to,
      cc: mail.cc,
      subject,
      text: mail.body,
      ...(mail.attachments?.length ? { attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content })) } : {}),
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
      const boxes = (await c.list()).filter((b) => ![...b.flags].some((f) => f.toLowerCase() === "\\noselect"));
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

  /** See MailProvider.plainFolder: resolved as moveMail does, then judged by its flags and its name. */
  async plainFolder(to: string): Promise<boolean> {
    if (to.toLowerCase() === "inbox" || to.toLowerCase() === "archive") return true;
    if (["trash", "junk"].includes(to.toLowerCase())) return false;
    return this.session(async (c) => {
      const b = (await c.list()).find((x) => x.path === to || x.name === to);
      if (!b || [...b.flags].some((f) => f.toLowerCase() === "\\noselect")) return false;
      if (b.specialUse && !["\\Archive", "\\All", "\\Flagged", "\\Important"].includes(b.specialUse)) return false;
      return !specialByName(b.path);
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
    const r = await this.session((c) => this.addedTo(c, "INBOX", cursor));
    if (!r.messages) return "expired";
    return { messages: r.messages.map(({ id, threadId }) => ({ id, threadId })), historyId: r.cursor };
  }

  async sentFolder(): Promise<string | undefined> {
    return this.session(async (c) => (await c.list()).find((b) => b.specialUse === "\\Sent")?.path);
  }

  async mailSince(folder: "sent" | "inbox", cursor?: string): Promise<{ messages: SinceMail[]; cursor: string }> {
    const box = folder === "sent" ? await this.sentFolder() : "INBOX";
    if (!box) return { messages: [], cursor: cursor ?? "" };
    return this.session(async (c) => {
      const r = await this.addedTo(c, box, cursor ?? "");
      return { messages: r.messages ?? [], cursor: r.cursor };
    });
  }

  /** A folder's messages since a "<uidValidity>:<uidNext>"; undefined when the folder was made anew since (or there's no cursor). */
  private async addedTo(c: ImapFlow, box: string, cursor: string) {
    const [validity, next] = cursor.split(":");
    const s = await c.status(box, { uidNext: true, uidValidity: true });
    const now = s ? `${s.uidValidity}:${s.uidNext}` : cursor;
    if (!s || String(s.uidValidity) !== validity) return { cursor: now };
    if (Number(s.uidNext) <= Number(next)) return { messages: [], cursor: now };
    const lock = await c.getMailboxLock(box);
    try {
      const fields = { uid: true, envelope: true, internalDate: true, headers: ["references", "in-reply-to"] };
      const msgs = await c.fetchAll(`${next}:*`, fields, { uid: true });
      return {
        messages: msgs
          .filter((m) => m.uid >= Number(next))
          .map((m) => {
            const threadId = threadOf(m);
            const at = isoDate(m.internalDate) || isoDate(m.envelope?.date);
            return {
              id: `${box}:${m.uid}`,
              threadId,
              at,
              starts: threadId === m.envelope?.messageId,
              from: m.envelope?.from?.[0]?.address,
            };
          }),
        cursor: now,
      };
    } finally {
      lock.release();
    }
  }
}

const snippet = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, SNIPPET);

/** The folders a search couldn't finish, in words: a few by name. */
export function notSearched(folders: string[], why = "the mail server failed or took too long"): string {
  const more = folders.length > 5 ? ` and ${folders.length - 5} more` : "";
  return `Not searched (${why}): ${folders
    .slice(0, 5)
    .map((f) => boxName(f).replace(/\s+/g, " ").slice(0, 80))
    .join(", ")}${more}.`;
}

const boxName = (box: string) => (box === "INBOX" ? "Inbox" : box);

function parseId(id: string): { box: string; uid: number } {
  const i = id.lastIndexOf(":");
  return { box: id.slice(0, i) || "INBOX", uid: Number(id.slice(i + 1)) };
}

function summary(box: string, m: FetchMessageObject): Omit<MailSummary, "snippet"> {
  return {
    id: `${box}:${m.uid}`,
    folder: boxName(box),
    threadId: threadOf(m),
    from: addresses(m.envelope?.from),
    to: addresses(m.envelope?.to),
    subject: m.envelope?.subject ?? "",
    date: isoDate(m.envelope?.date) || isoDate(m.internalDate),
    arrived: isoDate(m.internalDate),
    unread: !m.flags?.has("\\Seen"),
  };
}

/** "" for none, or for a Date header that isn't a date (the library hands it on as text). */
function isoDate(date?: Date | string): string {
  const at = new Date(date ?? "");
  return Number.isNaN(at.getTime()) ? "" : at.toISOString();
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

const files = (m: FetchMessageObject): FilePart[] => (m.bodyStructure ? filesOf(m.bodyStructure, textPart(m.bodyStructure)) : []);
/** What's told of a file: not where it is in the mail. */
const shown = ({ number, name, type, size }: FilePart): MailFile => ({ number, name, type, size });

const firstOf = (parts: string[]) => parts.map((key) => ({ key, start: 0, maxLength: FIRST }));

/** The mail's first words from the parts fetched with it; undefined when its text is in another part. */
export function firstText(m: Pick<FetchMessageObject, "bodyParts" | "bodyStructure">): string | undefined {
  if (!m.bodyParts || !m.bodyStructure) return undefined;
  const part = textPart(m.bodyStructure);
  if (!part) return "";
  const raw = m.bodyParts.get(part.part ?? "1");
  if (!raw) return undefined;
  const bytes = decoded(raw, part.encoding?.toLowerCase());
  let text: string;
  try {
    text = new TextDecoder(part.parameters?.charset ?? "utf-8").decode(bytes);
  } catch {
    text = bytes.toString("utf8"); // a charset nobody knows
  }
  return part.type === "text/html" ? stripHtml(text) : text;
}

/** A part's bytes without its transfer encoding; it may be cut off at the end. */
function decoded(raw: Buffer, encoding?: string): Buffer {
  if (encoding === "base64") return Buffer.from(raw.toString("latin1"), "base64");
  if (encoding !== "quoted-printable") return raw;
  const text = raw.toString("latin1").replace(/=[ \t]*\r?\n|=[0-9A-F]?$/gi, "");
  return Buffer.from(
    text.replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
    "latin1",
  );
}

/**
 * The mail tools take Gmail's search syntax; over IMAP the common parts work: from:, to:, cc:, subject:,
 * is:unread / is:read / is:starred, newer_than:Nd, older_than:Nd, after:YYYY/MM/DD, before:YYYY/MM/DD,
 * and plain words (searched in the whole message). "a OR b" matches either, between words and operators alike
 * ("from:anna OR to:anna"); brackets only group words for the reader.
 */
export function toImapSearch(query: string, now = Date.now()): SearchObject {
  const { q, words } = parseQuery(query, now);
  if (!words.length) return Object.keys(q).length ? q : { all: true };
  // One search holds one value of each key, but takes its keys in any case: "text" and "TEXT" are two words that must both
  // match. An `or` of one would do it too, but puts brackets around them, which not every server reads. More words than
  // spellings (16) aren't asked for.
  const search: Record<string, unknown> = { ...q };
  for (const word of words) {
    const [key, value] = word.length > 1 ? ["or", word] : Object.entries(word[0]!)[0]!;
    const spelled = Array.from({ length: 2 ** key.length }, (_, i) =>
      [...key].map((c, at) => ((i >> at) & 1 ? c.toUpperCase() : c)).join(""),
    );
    const free = spelled.find((k) => !(k in search));
    if (free) search[free] = value;
  }
  return search;
}

/** The search without its plain words, and those: each with its "a OR b" alternatives; a quoted phrase is one, and so is an operator given twice. */
function parseQuery(query: string, now: number): { q: SearchObject; words: SearchObject[][] } {
  const groups: SearchObject[][] = [];
  let or = false;
  /** What an OR would add to: the term just before it; none at the start, or after one left out. */
  let last: SearchObject[] | undefined;
  for (const token of query.match(/(?:[^\s"()]+:)?"[^"]*"|[^\s()]+/g) ?? []) {
    if (token === "OR") {
      or = !!last;
      continue;
    }
    const term = searchTerm(token, now);
    if (!or) last = undefined;
    if (term) {
      if (or) last!.push(term);
      else groups.push((last = [term]));
    }
    or = false;
  }
  const q: SearchObject = {};
  const words = groups.filter((g) => {
    const [key] = Object.keys(g[0]!);
    if (g.length > 1 || key === "text" || key! in q) return true;
    Object.assign(q, g[0]);
    return false;
  });
  return { q, words };
}

/** One word, phrase or operator as an IMAP search; undefined for one that says nothing here (a Gmail label, "from:" alone). */
function searchTerm(token: string, now: number): SearchObject | undefined {
  const m = token.match(/^(from|to|cc|subject|is|newer_than|older_than|after|before|in|label|category):(.*)$/i);
  const value = (m ? m[2]! : token).replace(/^"|"$/g, "");
  if (!value) return undefined;
  const ago = () => {
    const d = value.match(/^(\d+)([dmy])$/);
    return d ? new Date(now - Number(d[1]) * { d: 1, m: 30, y: 365 }[d[2] as "d" | "m" | "y"] * 86_400_000) : undefined;
  };
  const date = new Date(value.replace(/\//g, "-"));
  const day = Number.isNaN(date.getTime()) ? undefined : date;
  switch (m?.[1]?.toLowerCase()) {
    case "from":
      return { from: value };
    case "to":
      return { to: value };
    case "cc":
      return { cc: value };
    case "subject":
      return { subject: value };
    case "is":
      if (value === "unread") return { seen: false };
      if (value === "read") return { seen: true };
      return value === "starred" ? { flagged: true } : undefined;
    case "newer_than": {
      const since = ago();
      return since && { since };
    }
    case "older_than": {
      const before = ago();
      return before && { before };
    }
    case "after":
      return day && { since: day };
    case "before":
      return day && { before: day };
    case "in":
    case "label":
    case "category":
      return undefined; // Gmail labels: no IMAP equivalent here (every folder is searched; in:inbox, searchMail)
    default:
      return { text: value };
  }
}
