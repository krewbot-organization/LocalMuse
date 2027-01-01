// What the server itself reads of the person's mail in the background, whichever way it's connected: what they sent, and
// whole threads. An account is read over IMAP, Gmail as an app through its actions (connectors/gmail-threads.ts). A thread
// comes whole or not at all: with a mail missing or cut, what one quotes of it would pass for its writer's own words.
import type { AccountsApi } from "./accounts-api.ts";
import { LATE_TEXT } from "./types.ts";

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

export interface MailBox {
  id: string;
  /** Whether a To-do item or post with this source is from that thread here. */
  isFrom(sourceRef: string, threadId: string): boolean;
  /** What was sent since the cursor; without one, nothing yet, and where to go on from. */
  sentSince(cursor?: string): Promise<{ messages: Array<{ id: string; threadId: string; at: number }>; cursor: string }>;
  /** The whole thread; `mailId` is one of its sent mails. Throws when not all of it can be read. */
  thread(threadId: string, mailId: string): Promise<ThreadMail[]>;
}

/** An IMAP id is its folder's and the mail's number. */
const folderOf = (id: string) => id.slice(0, id.lastIndexOf(":"));

export function accountBox(api: Pick<AccountsApi, "mailSentSince" | "readThread">, id: string): MailBox {
  return {
    id,
    isFrom: (ref, threadId) => ref === `gmail:${threadId}`,
    sentSince: async (cursor) => {
      const r = await api.mailSentSince(id, cursor);
      return {
        cursor: r.cursor,
        messages: r.messages.map((m) => ({ id: m.id, threadId: m.threadId, at: Date.parse(m.at) || Date.now() })),
      };
    },
    thread: async (threadId, mailId) => {
      const r = await api.readThread(id, threadId);
      if (r.unsearched.length || r.messages.some((m) => m.body === LATE_TEXT)) throw new Error("not all of the thread could be read");
      return r.messages.map((m) => ({
        id: m.id,
        from: m.from,
        to: m.to,
        at: Date.parse(m.arrived ?? m.date) || 0,
        body: m.body,
        files: (m.files ?? []).map((f) => f.name),
        sent: folderOf(m.id) === folderOf(mailId),
      }));
    },
  };
}
