// Who promised what by when: the person to others, and others to the person. In a table of its own and not on the To-do
// list, which guests, the agent and the background runs read: what was promised in the owner's mail is the owner's only.
// So whatever hands these out asks first who's asking.
import { newId } from "../core/ids.ts";
import type { Db } from "../db/database.ts";
import type { EventHub } from "../core/events.ts";
import { addDays } from "../memory/facts.ts";
import type { NotedPromise } from "../protocol/models.ts";
import { RpcError } from "../core/errors.ts";

/** Closed ones can be brought back this long. */
const KEEP_DAYS = 30;
/** An own promise is in Now from the day before its day until this many days after. */
const OVERDUE_DAYS = 2;

interface Row {
  id: string;
  by: "person" | "other";
  who: string;
  address: string;
  what: string;
  day: string;
  quote: string;
  written_at: number;
  origin: "mail" | "text";
  source_ref: string;
  mail_id: string;
  state: NotedPromise["state"];
  kept_quote: string | null;
  created_at: number;
  closed_at: number | null;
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
  from: "mail" | "text";
  sourceRef: string;
  mailId: string;
}

export interface OpenPromise extends NewPromise {
  id: string;
}

export class Promises {
  constructor(
    private readonly db: Db,
    private readonly events: Pick<EventHub, "publish">,
    private readonly now: () => number,
    /** The person's day (YYYY-MM-DD) now. */
    private readonly today: () => string,
  ) {}

  /** Open ones by their day, then those closed lately, the newest first. */
  list(): NotedPromise[] {
    const since = this.now() - KEEP_DAYS * 86_400_000;
    const rows = this.db
      .query(
        "SELECT * FROM promises WHERE state = 'open' OR closed_at >= ? ORDER BY state = 'open' DESC, CASE WHEN state = 'open' THEN day END, closed_at DESC, created_at",
      )
      .all(since) as Row[];
    return rows.map((r) => this.shown(r));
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
    }));
  }

  /** Notes one, unless this mail's promise by that day is there already, also one the person has closed or removed. */
  add(p: NewPromise): boolean {
    if (this.db.query("SELECT 1 FROM promises WHERE mail_id = ? AND by = ? AND day = ?").get(p.mailId, p.by, p.day)) return false;
    this.db
      .query(
        `INSERT INTO promises (id, by, who, address, what, day, quote, written_at, origin, source_ref, mail_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(newId(), p.by, p.who, p.address, p.what, p.day, p.quote, p.writtenAt, p.from, p.sourceRef, p.mailId, this.now());
    this.events.publish({ type: "promises.changed" });
    return true;
  }

  /** The one who promised named another day. */
  move(id: string, to: Pick<NewPromise, "day" | "quote" | "writtenAt" | "mailId">): void {
    this.db
      .query("UPDATE promises SET day = ?, quote = ?, written_at = ?, mail_id = ? WHERE id = ? AND state = 'open'")
      .run(to.day, to.quote, to.writtenAt, to.mailId, id);
    this.events.publish({ type: "promises.changed" });
  }

  setState(id: string, state: NotedPromise["state"], keptQuote?: string): NotedPromise {
    const done = this.db
      .query("UPDATE promises SET state = ?, kept_quote = ?, closed_at = ? WHERE id = ?")
      .run(state, keptQuote ?? null, state === "open" ? null : this.now(), id);
    if (!done.changes) throw RpcError.notFound("Promise");
    this.events.publish({ type: "promises.changed" });
    return this.shown(this.db.query("SELECT * FROM promises WHERE id = ?").get(id) as Row);
  }

  /** Looking in mail was turned off: what came from there goes. */
  forget(from: "mail" | "text"): void {
    if (this.db.query("DELETE FROM promises WHERE origin = ?").run(from).changes) this.events.publish({ type: "promises.changed" });
  }

  /** Closed long ago, or open with nobody having said anything for as long after its day. */
  tidy(): void {
    this.db
      .query("DELETE FROM promises WHERE closed_at < ? OR (state = 'open' AND day < ?)")
      .run(this.now() - KEEP_DAYS * 86_400_000, addDays(this.today(), -KEEP_DAYS));
  }

  private shown(r: Row): NotedPromise {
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
      ...(r.closed_at ? { closedAt: r.closed_at } : {}),
    };
  }
}
