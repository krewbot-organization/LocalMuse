// What the server itself reads of the person's mail in the background, whichever way it's connected: what they sent, and
// whole threads. An account is read over IMAP, Gmail as an app through its actions (connectors/gmail-threads.ts). A thread
// comes whole or not at all: with a mail missing or cut, what one quotes of it would pass for its writer's own words.
import type { AccountsApi } from "./accounts-api.ts";
import { LATE_TEXT } from "./types.ts";

/** Why mail couldn't be read, in words of our own: whatever else an error says may hold a subject, and stays out of the log. */
export class Unread extends Error {}
export const whyUnread = (err: unknown) => (err instanceof Unread ? err.message : "failed");

export interface ThreadMail {
  id: string;
  from: string;
  to: string;
  at: number;
  body: string;
  files: string[];
  /** In the Sent folder: written by the person, whatever its From says. */
  sent: boolean;
}

export interface NewMail {
  id: string;
  threadId: string;
  at: number;
  /** The first of its thread: an answer to nothing. */
  starts?: boolean;
}

/** What a search shows of a mail. */
export interface FoundMail {
  id: string;
  threadId: string;
  at: number;
  subject: string;
}

export interface MailBox {
  id: string;
  /** Whether a To-do item or post with this source is from that thread here. */
  isFrom(sourceRef: string, threadId: string): boolean;
  /** What was sent, or came into the inbox, since the cursor; without one, nothing yet, and where to go on from. */
  since(folder: "sent" | "inbox", cursor?: string): Promise<{ messages: NewMail[]; cursor: string }>;
  /**
   * The whole thread; `mailId` is one of its mails. Throws when not all of it can be read. `anywhere`: that mail may be archived,
   * and who sent the others isn't always known then (`sent` is false).
   */
  thread(threadId: string, mailId: string, anywhere?: boolean): Promise<ThreadMail[]>;
  /** The thread as a To-do item's source. */
  ref(threadId: string): string;
  /** All mail that matches, in every folder but Spam and Trash. Throws when that isn't all, or not every folder was searched. */
  search(query: string): Promise<FoundMail[]>;
}
/** More than this is too much to go through. */
export const MAX_FOUND = 50;

/** An IMAP id is its folder's and the mail's number. */
const folderOf = (id: string) => id.slice(0, id.lastIndexOf(":"));

export function accountBox(api: Pick<AccountsApi, "mailSince" | "readThread" | "searchMail" | "sentFolder">, id: string): MailBox {
  return {
    id,
    isFrom: (ref, threadId) => ref === `gmail:${threadId}`,
    ref: (threadId) => `gmail:${threadId}`,
    since: async (folder, cursor) => {
      const r = await api.mailSince(id, folder, cursor);
      return {
        cursor: r.cursor,
        messages: r.messages.map((m) => ({ id: m.id, threadId: m.threadId, at: Date.parse(m.at) || Date.now(), starts: !!m.starts })),
      };
    },
    search: async (query) => {
      const r = await api.searchMail(id, query, MAX_FOUND);
      if (r.unsearched.length || r.more || r.messages.length >= MAX_FOUND) throw new Unread("not all mail could be searched");
      return r.messages.map((m) => ({ id: m.id, threadId: m.threadId, at: Date.parse(m.arrived ?? m.date) || 0, subject: m.subject }));
    },
    thread: async (threadId) => {
      const [r, sent] = await Promise.all([api.readThread(id, threadId), api.sentFolder(id)]);
      if (r.unsearched.length || r.messages.some((m) => m.body === LATE_TEXT)) throw new Unread("not all of the thread could be read");
      return r.messages.map((m) => ({
        id: m.id,
        from: m.from,
        to: m.to,
        at: Date.parse(m.arrived ?? m.date) || 0,
        body: m.body,
        files: (m.files ?? []).map((f) => f.name),
        sent: !!sent && folderOf(m.id) === sent,
      }));
    },
  };
}
