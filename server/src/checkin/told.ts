import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { TrackingItem } from "../protocol/models.ts";

const KEPT_MS = 180 * 86_400_000;
const LOOK_BACK_MS = 30 * 86_400_000;
const MAX_READ = 300;

/** What the person last heard about an item. */
export interface Telling {
  title: string;
  status: string;
  due?: string;
  /** The last day it was said (theirs, YYYY-MM-DD); "" when only that it was, not when. */
  day: string;
  /** Its mail thread or event had news since. */
  news?: boolean;
  at: number;
}

/**
 * What the person was told of each To-do item, kept under its source, so the same mail thread or event is the same item
 * when it's closed and added again; an item without one goes by its id. Another source is another item, however alike.
 */
export class Told {
  constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  get(item: Pick<TrackingItem, "id" | "sourceRef">): Telling | undefined {
    const v = kvGet(this.db, key(item.sourceRef ?? item.id));
    return v ? (JSON.parse(v) as Telling) : undefined;
  }

  said(item: Pick<TrackingItem, "id" | "sourceRef" | "title" | "status" | "dueDate">, day: string): void {
    this.put(item.sourceRef ?? item.id, { title: item.title, status: item.status, due: item.dueDate, day, at: this.now() });
  }

  /** Not to come up again today, with what was last told unchanged. */
  notToday(item: Pick<TrackingItem, "id" | "sourceRef">, day: string): void {
    const t = this.get(item);
    if (t) this.put(item.sourceRef ?? item.id, { ...t, day });
  }

  /** A mail thread or event has news: a date that moves after this may be said. */
  news(sourceRef: string): void {
    const t = this.get({ id: "", sourceRef });
    if (t && !t.news) this.put(sourceRef, { ...t, news: true });
  }

  prune(): void {
    this.db.query("DELETE FROM kv WHERE key LIKE 'told:%' AND json_extract(value, '$.at') < ?").run(this.now() - KEPT_MS);
  }

  /**
   * Whether a message in the main chat already spoke of an item nothing is kept of: a watch or a task told of it, in its
   * own words. Only a message from after the item was added, never an answer, that names every amount the item does (one
   * at least) and has most of its title or status; two amounts or more need only a few words.
   * Anything less is no proof, and once too often is better than lost.
   */
  spokenOf(item: Pick<TrackingItem, "title" | "status" | "createdAt">, mainChatId: string): boolean {
    const mine = amounts(`${item.title} ${item.status}`);
    if (!mine.size) return false;
    const rows = this.db
      .query(
        `SELECT parts FROM (
           SELECT id, author, parts, created_at, LAG(author) OVER (ORDER BY id) before
           FROM messages WHERE chat_id = ?1 AND hidden = 0 AND author IN ('user', 'agent')
         ) WHERE author = 'agent' AND before IS NOT 'user' AND created_at > ?2 ORDER BY id DESC LIMIT ?3`,
      )
      .all(mainChatId, Math.max(item.createdAt, this.now() - LOOK_BACK_MS), MAX_READ) as Array<{ parts: string }>;
    return rows.some((m) => {
      const text = (JSON.parse(m.parts) as Array<{ type: string; text?: string }>).map((p) => (p.type === "text" ? p.text : "")).join(" ");
      const theirs = amounts(text);
      return [...mine].every((a) => theirs.has(a)) && covers(text, item, mine.size > 1);
    });
  }

  private put(ref: string, t: Telling): void {
    kvSet(this.db, key(ref), JSON.stringify(t));
  }
}

const key = (ref: string) => `told:${ref}`;
const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu));
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

/**
 * Whether a text has half of a title's longer words, three or more; or one of them and most of the status line's. With
 * `few`: any three.
 */
function covers(text: string, item: { title: string; status: string }, few: boolean): boolean {
  const said = words(text);
  const title = words(item.title);
  const status = new Set([...words(item.status)].filter((w) => !title.has(w)));
  const [t, s] = [shared(title, said), shared(status, said)];
  return (few && t + s >= 3) || (t >= 3 && t * 2 >= title.size) || (t >= 1 && s >= 4 && s >= status.size * 0.6);
}

const NUMBER = String.raw`\d{1,12}(?:[.,]\d{1,3}){0,4}`;
const MONEY = String.raw`[$€£¥₹₩]|(?:EUR|USD|GBP|CHF|SEK|NOK|DKK|PLN|INR|JPY|CAD|AUD|kr|zł|euros?|dollars?|pounds?)(?![\p{L}])`;
const AMOUNT = new RegExp(`(?:${MONEY})\\s?(${NUMBER})|(?<![\\d.,])(${NUMBER})\\s?(?:${MONEY})`, "giu");

/** The amounts of money in a text, as numbers: "€1.200,50" and "1,200.50 EUR" are the same. */
export function amounts(s: string): Set<number> {
  return new Set(
    [...s.matchAll(AMOUNT)].map((m) => {
      const n = (m[1] ?? m[2])!;
      const cents = /[.,](\d{1,2})$/.exec(n)?.[1];
      return Number((cents ? n.slice(0, -cents.length - 1) : n).replace(/[.,]/g, "") + (cents ? `.${cents}` : ""));
    }),
  );
}

/** Whether an item names an amount the person wasn't told. */
export function newAmount(item: { title: string; status: string }, told: { title: string; status: string }): boolean {
  const known = amounts(`${told.title} ${told.status}`);
  return [...amounts(`${item.title} ${item.status}`)].some((a) => !known.has(a));
}
