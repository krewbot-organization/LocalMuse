// A mail search or thread read goes through every folder of the account, on two connections (one where the server
// doesn't allow a second): one per folder would hit its limit. It has a time limit, and so has each folder: one that
// fails or hangs is left out and named, and what the others hold still comes back.
import type { ImapFlow, ListResponse } from "imapflow";
import { specialUse } from "imapflow/lib/special-use.js";
import { AccountApiError } from "./types.ts";

/** Milliseconds: for all folders together, the least one folder gets, and for the text after: a search's first words, a thread's mails. */
export const LIMITS = { folders: 20_000, folder: 5_000, texts: 10_000, thread: 30_000 };
export type Limits = typeof LIMITS;

/** Connections a walk uses side by side, and how many each may open in turn: a hung or dropped one is closed before the next. */
const LANES = 2;
const MAX_CONNECTIONS = 3;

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

/** One walk at a time per account (`key`), in the order asked: searches made together share the account's connections. */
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

/** One of a walk's connections: opened when first used, again after it was dropped. */
class Lane {
  private c?: ImapFlow;
  private opened = 0;

  constructor(
    private readonly open: () => ImapFlow,
    private readonly ready: (c: ImapFlow) => void,
  ) {}

  async client(ms: number): Promise<ImapFlow> {
    if (this.c?.usable) return this.c;
    this.drop();
    if (this.opened >= MAX_CONNECTIONS) throw new Error("The mail server keeps dropping the connection");
    this.opened++;
    this.c = this.open();
    await within(this.c.connect(), ms);
    this.ready(this.c);
    return this.c;
  }

  drop(): void {
    this.c?.close();
    this.c = undefined;
  }

  async close(): Promise<void> {
    if (this.c?.usable) await within(this.c.logout(), 2_000).catch(() => {});
    this.drop();
  }
}

export class FolderWalk {
  private readonly lanes: Lane[];
  /** What the server listed: a connection without it asks again for each folder before opening it. */
  private listed?: Map<string, unknown>;
  private end: number;

  constructor(
    open: () => ImapFlow,
    private readonly limits: Limits,
  ) {
    this.lanes = Array.from(
      { length: LANES },
      () => new Lane(open, (c) => this.listed && Object.assign(c, { folders: new Map(this.listed) })),
    );
    this.end = Date.now() + limits.folders;
  }

  private left(): number {
    return this.end - Date.now();
  }

  /** The time for what comes next, whatever the folders took. */
  allow(ms: number): void {
    this.end = Date.now() + ms;
  }

  /** The folders to look in (mailFolders). A server that can't be reached is an error, not a folder left out. */
  async folders(): Promise<MailFolders> {
    try {
      const c = await this.lanes[0]!.client(this.left());
      // How many mails each has, only where the server says so in the same answer.
      const status = c.capabilities.has("LIST-STATUS") ? { statusQuery: { messages: true } } : {};
      const list = await within(c.list(status), this.left());
      // A copy each: a connection empties its own when it closes.
      this.listed = new Map((c as unknown as { folders: Map<string, unknown> }).folders);
      return mailFolders(list);
    } catch (err) {
      if (err instanceof TimeUp) throw new AccountApiError(504, "The mail server took too long to answer");
      throw err;
    }
  }

  /**
   * Runs `visit` in each folder, opened read-only, two at a time; the folders it couldn't finish, in the order given. One
   * folder gets at most `share` of the time left, so a hung one leaves time for the others: the Inbox, the largest for
   * most, more than the rest.
   */
  async each(
    paths: string[],
    visit: (c: ImapFlow, path: string) => Promise<void>,
    share = (path: string) => (path === "INBOX" ? 3 / 4 : 1 / 3),
  ): Promise<string[]> {
    const todo = [...paths];
    const done = new Set<string>();
    let tried = 0;
    let finish = () => {};
    // Nothing waits for a second connection that hangs once the first has been through every folder.
    const finished = new Promise<void>((r) => (finish = r));
    const work = async (lane: Lane) => {
      while (todo.length && this.left() > 0) {
        let c: ImapFlow;
        try {
          c = await lane.client(this.left());
        } catch {
          return; // The other connection, if there is one, does the rest.
        }
        const path = todo.shift();
        if (path === undefined) return;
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
          done.add(path);
        } catch (err) {
          if (err instanceof TimeUp) lane.drop();
        }
        if (++tried === paths.length) finish();
      }
    };
    await Promise.race([Promise.all(this.lanes.slice(0, paths.length).map(work)), finished]);
    return paths.filter((p) => !done.has(p));
  }

  async close(): Promise<void> {
    await Promise.all(this.lanes.map((l) => l.close()));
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
 * can have a "Trash" and a "Deleted Messages", with one of them flagged. The person's own "Novel/Drafts" is searched. One the
 * server says is empty isn't opened.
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
  const empty = new Set(open.filter((b) => b.status?.messages === 0).map((b) => b.path));
  return {
    paths: [...new Set([...first, ...open.map((b) => b.path)])].filter((p) => !empty.has(p)),
    ...(sent ? { sent } : {}),
    ...(all ? { all } : {}),
  };
}
