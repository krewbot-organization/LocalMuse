// A mail search or thread read goes through every folder of the account, one after the other on one connection: a
// connection per folder would hit the server's limit. It has a time limit, and so has each folder: one that fails or
// hangs is left out and named, and what the others hold still comes back.
import type { ImapFlow, ListResponse } from "imapflow";
import { specialUse } from "imapflow/lib/special-use.js";
import { AccountApiError } from "./types.ts";

/** Milliseconds: for all folders together, the least one folder gets, and for the text after: a search's first words, a thread's mails. */
export const LIMITS = { folders: 20_000, folder: 5_000, texts: 10_000, thread: 30_000 };
export type Limits = typeof LIMITS;

/** Connections one walk may open, one at a time: a hung or dropped one is closed before the next. */
const MAX_CONNECTIONS = 4;

class TimeUp extends Error {}

/** `work`, or TimeUp after `ms` (its own end is then ignored: the connection it's on gets closed). */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  work.catch(() => {});
  try {
    return await Promise.race([work, new Promise<never>((_, no) => (timer = setTimeout(() => no(new TimeUp()), Math.max(ms, 0))))]);
  } finally {
    clearTimeout(timer);
  }
}

const turns = new Map<string, Promise<unknown>>();

/** One walk at a time per account (`key`), in the order asked: searches made together share the account's one connection slot. */
export async function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
  const before = turns.get(key);
  const mine = (async () => {
    await before?.catch(() => {});
    return run();
  })();
  turns.set(key, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === mine) turns.delete(key);
  }
}

export class FolderWalk {
  private c?: ImapFlow;
  private opened = 0;
  private end: number;

  constructor(
    private readonly open: () => ImapFlow,
    private readonly limits: Limits,
  ) {
    this.end = Date.now() + limits.folders;
  }

  private left(): number {
    return this.end - Date.now();
  }

  /** The time for what comes next, whatever the folders took. */
  allow(ms: number): void {
    this.end = Date.now() + ms;
  }

  private async client(): Promise<ImapFlow> {
    if (this.c?.usable) return this.c;
    this.drop();
    if (this.opened >= MAX_CONNECTIONS) throw new Error("The mail server keeps dropping the connection");
    this.opened++;
    this.c = this.open();
    await within(this.c.connect(), this.left());
    return this.c;
  }

  private drop(): void {
    this.c?.close();
    this.c = undefined;
  }

  /** The folders to look in (mailFolders). A server that can't be reached is an error, not a folder left out. */
  async folders(): Promise<MailFolders> {
    try {
      const c = await this.client();
      return mailFolders(await within(c.list(), this.left()));
    } catch (err) {
      if (err instanceof TimeUp) throw new AccountApiError(504, "The mail server took too long to answer");
      throw err;
    }
  }

  /**
   * Runs `visit` in each folder, opened read-only; the folders it couldn't finish. One folder gets at most `share` of the
   * time left, so a hung one leaves time for the others: the Inbox, the largest for most, more than the rest.
   */
  async each(
    paths: string[],
    visit: (c: ImapFlow, path: string) => Promise<void>,
    share = (path: string) => (path === "INBOX" ? 3 / 4 : 1 / 3),
  ): Promise<string[]> {
    const missed: string[] = [];
    for (const [i, path] of paths.entries()) {
      let c: ImapFlow;
      try {
        if (this.left() <= 0) throw new TimeUp();
        c = await this.client();
      } catch {
        return [...missed, ...paths.slice(i)];
      }
      const run = async () => {
        const lock = await c.getMailboxLock(path, { readOnly: true });
        try {
          if (c.mailbox && c.mailbox.exists) await visit(c, path);
        } finally {
          lock.release();
        }
      };
      try {
        await within(run(), Math.min(this.left(), Math.max(this.left() * share(path), this.limits.folder)));
      } catch (err) {
        missed.push(path);
        if (err instanceof TimeUp) this.drop();
      }
    }
    return missed;
  }

  async close(): Promise<void> {
    if (this.c?.usable) await within(this.c.logout(), 2_000).catch(() => {});
    this.drop();
  }
}

export interface MailFolders {
  /** In the order they're looked in: Inbox, Sent, Archive, All Mail, then the person's own. */
  paths: string[];
  sent?: string;
  /** Holds the other folders' mails too (Gmail's All Mail). */
  all?: string;
}

const OUT = ["\\Trash", "\\Junk", "\\Drafts"].map((f) => f.toLowerCase());
/** A folder's use by its name, in many languages: at the top (or right under INBOX), where mail apps make theirs. */
const byName = (b: ListResponse) => {
  const parent = b.path.slice(0, -(b.name.length + 1));
  return !parent || parent.toUpperCase() === "INBOX" ? (specialUse(false, b).flag ?? "").toLowerCase() : "";
};

/**
 * Every folder that holds the person's mail: not Trash, Junk or Drafts nor what's inside them, and not one that only
 * holds other folders. By the server's flags, and by name for a folder with none: an account used from several mail apps
 * can have a "Trash" and a "Deleted Messages", with one of them flagged. The person's own "Novel/Drafts" is searched.
 */
export function mailFolders(list: ListResponse[]): MailFolders {
  const has = (b: ListResponse, uses: string[]) =>
    uses.includes((b.specialUse ?? "").toLowerCase()) || [...b.flags].some((f) => uses.includes(f.toLowerCase()));
  const out = list.filter((b) => has(b, OUT) || (!b.specialUse && OUT.includes(byName(b))));
  const open = list.filter(
    (b) => !has(b, ["\\noselect", "\\nonexistent"]) && !out.some((o) => b.path === o.path || b.path.startsWith(o.path + o.delimiter)),
  );
  const use = (flag: string) => open.find((b) => b.specialUse === flag)?.path;
  const [sent, all] = [use("\\Sent"), use("\\All")];
  const first = ["INBOX", sent, use("\\Archive"), all].filter((p): p is string => !!p);
  return { paths: [...new Set([...first, ...open.map((b) => b.path)])], ...(sent ? { sent } : {}), ...(all ? { all } : {}) };
}
