// Who promised what by when: the person to others, and others to the person. In a table of its own and not on the To-do
// list, which guests, the agent and the background runs read: what was promised in the owner's mail is the owner's only.
// So whatever hands these out asks first who's asking.
import { newId } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { EventHub } from "../core/events.ts";
import { addDays } from "../memory/facts.ts";
import { mentions } from "../core/said.ts";
import { sharesWord } from "../feed/topics.ts";
import type { NotedPromise } from "../protocol/models.ts";
import { RpcError } from "../core/errors.ts";

const log = logger("promises");
/** Closed ones can be brought back this long. */
const KEEP_DAYS = 30;
/** An own promise is in Now from the day before its day until this many days after. */
const OVERDUE_DAYS = 2;
/** When one of the owner's apps first asked for the list (kv): before that nothing is noted, as nobody would see it. */
const SHOWN = "promises.shown";
/** The ids the last question to the person was about (kv). */
const ASKED = "promises.asked";

interface Row {
  id: string;
  by: "person" | "other";
  who: string;
  address: string;
  what: string;
  day: string;
  quote: string;
  written_at: number;
  origin: NotedPromise["from"];
  source_ref: string;
  mail_id: string;
  state: NotedPromise["state"];
  kept_quote: string | null;
  maybe_done: number;
  created_at: number;
  closed_at: number | null;
  quiet_at: number | null;
}

export interface NewPromise {
  by: "person" | "other";
  who: string;
  /** The other one's address, lower case. */
  address: string;
  what: string;
  day: string;
  quote: string;
  writtenAt: number;
  from: NotedPromise["from"];
  sourceRef: string;
  mailId: string;
}

export interface OpenPromise extends NewPromise {
  id: string;
  /** The person was asked about it, or something came that may be it: no question about it. */
  quiet: boolean;
  /** A later mail may have settled it. */
  maybeDone: boolean;
}

export class Promises {
  constructor(
    private readonly db: Db,
    private readonly events: Pick<EventHub, "publish">,
    private readonly now: () => number,
    /** The person's day (YYYY-MM-DD) now. */
    private readonly today: () => string,
  ) {}

  /** The list for one of the owner's apps. */
  show(): NotedPromise[] {
    if (!this.shown()) kvSet(this.db, SHOWN, new Date(this.now()).toISOString());
    return this.list();
  }

  /** Whether the owner has an app that shows them. */
  shown(): boolean {
    return !!kvGet(this.db, SHOWN);
  }

  /** How many ask "Is this done?". */
  asking(): number {
    return (this.db.query("SELECT COUNT(*) n FROM promises WHERE state = 'open' AND maybe_done = 1").get() as { n: number }).n;
  }

  /** Open ones by their day, then those closed lately, the newest first. */
  list(): NotedPromise[] {
    const since = this.now() - KEEP_DAYS * 86_400_000;
    const rows = this.db
      .query(
        "SELECT * FROM promises WHERE state = 'open' OR closed_at >= ? ORDER BY state = 'open' DESC, CASE WHEN state = 'open' THEN day END, closed_at DESC, created_at",
      )
      .all(since) as Row[];
    return rows.map((r) => this.given(r));
  }

  open(): OpenPromise[] {
    return (this.db.query("SELECT * FROM promises WHERE state = 'open' ORDER BY day, created_at").all() as Row[]).map((r) => ({
      id: r.id,
      by: r.by,
      who: r.who,
      address: r.address,
      what: r.what,
      day: r.day,
      quote: r.quote,
      writtenAt: r.written_at,
      from: r.origin,
      sourceRef: r.source_ref,
      mailId: r.mail_id,
      quiet: r.quiet_at !== null,
      maybeDone: !!r.maybe_done,
    }));
  }

  /**
   * Notes one and gives its id, unless it's there already, also one the person has closed or removed: from the same mail, or the same
   * promise once from mail and once told in a chat, or in the same mail read from two accounts.
   */
  add(p: NewPromise): string | undefined {
    const sameDay = this.db.query("SELECT * FROM promises WHERE by = ? AND day = ?").all(p.by, p.day) as Row[];
    const told = (r: Row) => (p.from === "chat" || r.origin === "chat") && sharesWord(r.who, p.who) && mentions(r.what, p.what);
    const same = (r: Row) =>
      !!p.mailId && ((r.mail_id === p.mailId && mentions(r.what, p.what)) || (r.address === p.address && r.quote === p.quote));
    if (sameDay.some((r) => same(r) || told(r))) return undefined;
    const id = newId();
    this.db
      .query(
        `INSERT INTO promises (id, by, who, address, what, day, quote, written_at, origin, source_ref, mail_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, p.by, p.who, p.address, p.what, p.day, p.quote, p.writtenAt, p.from, p.sourceRef, p.mailId, this.now());
    this.events.publish({ type: "promises.changed" });
    return id;
  }

  /** The one who promised named another day. */
  move(id: string, to: Pick<NewPromise, "day" | "quote" | "writtenAt" | "mailId">): void {
    this.db
      .query(
        "UPDATE promises SET day = ?, quote = ?, written_at = ?, mail_id = ?, maybe_done = 0, quiet_at = NULL WHERE id = ? AND state = 'open'",
      )
      .run(to.day, to.quote, to.writtenAt, to.mailId, id);
    this.events.publish({ type: "promises.changed" });
  }

  /** No question about these any more: one was sent about them all (`question`), or something came. */
  asked(ids: string[], question = false): void {
    if (question) kvSet(this.db, ASKED, JSON.stringify(ids));
    const set = this.db.query("UPDATE promises SET quiet_at = ? WHERE id = ? AND quiet_at IS NULL");
    for (const id of ids) set.run(this.now(), id);
  }

  /** The last question was about this one. */
  inQuestion(id: string): boolean {
    return (JSON.parse(kvGet(this.db, ASKED) ?? "[]") as string[]).includes(id);
  }

  setState(id: string, state: NotedPromise["state"], keptQuote?: string): NotedPromise {
    const was = this.db.query("SELECT state, maybe_done, kept_quote FROM promises WHERE id = ?").get(id) as Row | null;
    // Counts only, as for To-dos (tracking.ts).
    if (was?.maybe_done && !keptQuote) log.info("asked if done", { of: "promise", then: state });
    if (was?.kept_quote && state === "open") log.info("closed by itself", { of: "promise", then: "brought back" });
    const done = this.db
      .query("UPDATE promises SET state = ?, kept_quote = ?, closed_at = ?, maybe_done = 0 WHERE id = ?")
      .run(state, keptQuote ?? null, state === "open" ? null : this.now(), id);
    if (!done.changes) throw RpcError.notFound("Promise");
    this.events.publish({ type: "promises.changed" });
    return this.given(this.db.query("SELECT * FROM promises WHERE id = ?").get(id) as Row);
  }

  /** A later mail may have settled it, but doesn't say so itself: it stays open, and the person is asked there. */
  maybeDone(id: string): void {
    this.db.query("UPDATE promises SET maybe_done = 1 WHERE id = ? AND state = 'open'").run(id);
    this.events.publish({ type: "promises.changed" });
  }

  /** Looking in mail was turned off: what came from there goes. */
  forget(from: NotedPromise["from"]): void {
    if (this.db.query("DELETE FROM promises WHERE origin = ?").run(from).changes) this.events.publish({ type: "promises.changed" });
  }

  /** Closed long ago, or open with nobody having said anything for as long after its day. */
  tidy(): void {
    this.db
      .query("DELETE FROM promises WHERE closed_at < ? OR (state = 'open' AND day < ?)")
      .run(this.now() - KEEP_DAYS * 86_400_000, addDays(this.today(), -KEEP_DAYS));
  }

  private given(r: Row): NotedPromise {
    const today = this.today();
    return {
      id: r.id,
      by: r.by,
      who: r.who,
      what: r.what,
      day: r.day,
      now: r.state === "open" && r.by === "person" && addDays(r.day, -1) <= today && today <= addDays(r.day, OVERDUE_DAYS),
      quote: r.quote,
      writtenAt: r.written_at,
      from: r.origin,
      ...(r.source_ref.startsWith("app:") ? { sourceUrl: r.source_ref.slice("app:".length) } : {}),
      state: r.state,
      ...(r.kept_quote ? { keptQuote: r.kept_quote } : {}),
      ...(r.maybe_done ? { maybeDone: true } : {}),
      ...(r.closed_at ? { closedAt: r.closed_at } : {}),
    };
  }
}
