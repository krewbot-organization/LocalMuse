import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { TrackingItem } from "../protocol/models.ts";

const KEPT_MS = 180 * 86_400_000;
const LOOK_BACK_MS = 30 * 86_400_000;
const MAX_READ = 300;

/** What's kept of an item the person was told of. */
export interface Telling {
  /** The To-do item it was. */
  id: string;
  /** The last day it was said (theirs, YYYY-MM-DD); "" when only that it was, not when. */
  day: string;
  at: number;
  /** The check-in's message that said it. */
  messageId?: string;
  /** The amounts and times of day it named. */
  facts: string[];
  /** Something new came in since: to be said when it's urgent. */
  changed?: boolean;
  /** The date a check-in put it off to by itself: no reason to say it on that day. */
  putOff?: string;
}

type Item = Pick<TrackingItem, "id" | "sourceRef" | "title" | "status">;

/**
 * What the person was told of each To-do item, kept under its source, so the same mail thread or event is the same item
 * when it's closed and added again; an item without one goes by its id. Another source is another item, however alike.
 */
export class Told {
  constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  get(item: Pick<Item, "id" | "sourceRef">): Telling | undefined {
    const v = kvGet(this.db, key(item));
    return v ? (JSON.parse(v) as Telling) : undefined;
  }

  /** The person was told, in these words when they aren't the item's own. */
  said(item: Item, day: string, text = "", messageId?: string): void {
    this.put(item, { id: item.id, day, at: this.now(), messageId, facts: [...facts(`${item.title} ${item.status} ${text}`)] });
  }

  put(item: Pick<Item, "id" | "sourceRef">, t: Telling): void {
    kvSet(this.db, key(item), JSON.stringify(t));
  }

  prune(): void {
    this.db.query("DELETE FROM kv WHERE key LIKE 'told:%' AND json_extract(value, '$.at') < ?").run(this.now() - KEPT_MS);
  }

  /**
   * When a message in a chat last spoke of an item after `since`: a watch or a task told of it, in its own words. Never an
   * answer, and only one that names every amount and time of day the item does, two at least, shares three words with it,
   * and is closer to it than to any other item. Not the check-in's
   * own: those are kept by item. Anything less is no proof, and once too often is better than lost.
   */
  spokenOf(item: Item, all: Item[], chatId: string, since: number): number | undefined {
    const mine = facts(`${item.title} ${item.status}`);
    if (mine.size < 2) return undefined;
    const shared = (i: Item, said: Set<string>, letters: number) =>
      [...words(`${i.title} ${i.status}`)].filter((w) => w.length >= letters && said.has(w)).length;
    const rows = this.db
      .query(
        `SELECT parts, created_at at FROM (
           SELECT id, author, parts, created_at, LAG(author) OVER (ORDER BY id) before
           FROM messages WHERE chat_id = ?1 AND hidden = 0 AND author IN ('user', 'agent')
         ) WHERE author = 'agent' AND before IS NOT 'user' AND created_at > ?2
           AND id NOT IN (SELECT json_extract(value, '$.messageId') FROM kv WHERE key LIKE 'told:%' AND json_extract(value, '$.messageId') IS NOT NULL)
         ORDER BY id DESC LIMIT ?3`,
      )
      .all(chatId, Math.max(since, this.now() - LOOK_BACK_MS), MAX_READ) as Array<{ parts: string; at: number }>;
    return rows.find((m) => {
      const text = (JSON.parse(m.parts) as Array<{ type: string; text?: string }>).map((p) => (p.type === "text" ? p.text : "")).join(" ");
      // Dates told ahead ("Coming up") aren't about something to act on now.
      if (/^Coming up[,:]/.test(text)) return false;
      const [theirs, said] = [facts(text), words(text)];
      if (shared(item, said, 4) < 3 || ![...mine].every((f) => theirs.has(f))) return false;
      const n = shared(item, said, 3);
      return !all.some((o) => o.id !== item.id && shared(o, said, 3) >= n);
    })?.at;
  }
}

const key = (item: Pick<Item, "id" | "sourceRef">) => `told:${item.sourceRef ?? item.id}`;
const words = (s: string) => new Set(s.toLowerCase().match(/\p{L}{3,}/gu));

const NUMBER = String.raw`(?:\d{1,3}(?:[.,'’ \u00a0\u202f]\d{3})+(?!\d)|\d{1,12})(?:[.,]\d{1,2}(?!\d))?`;
const MONEY = String.raw`[$€£¥₹₩₪]|(?<!\p{L})(?:EUR|USD|GBP|CHF|SEK|NOK|DKK|PLN|INR|JPY|CAD|AUD|Rs\.?|kr|zł|euros?|dollars?|pounds?)(?!\p{L})`;
const AMOUNT = new RegExp(`(?:${MONEY})\\s?(${NUMBER})|(?<![\\d.,])(${NUMBER})\\s?(?:${MONEY})`, "giu");

/** The amounts of money in a text, as numbers: "€1.200,50" and "1,200.50 EUR" are the same. */
export function amounts(s: string): Set<number> {
  return new Set(
    [...s.matchAll(AMOUNT)].map((m) => {
      const n = (m[1] ?? m[2])!;
      const cents = /[.,](\d{1,2})$/.exec(n)?.[1];
      return Number((cents ? n.slice(0, -cents.length - 1) : n).replace(/\D/g, "") + (cents ? `.${cents}` : ""));
    }),
  );
}

const TIME = /(?<![\d:.,])(\d{1,2})(?::([0-5]\d))?\s?([ap])\.?m\b|(?<![\d:.,])([01]?\d|2[0-3])[:h]([0-5]\d)(?![\d:])/giu;

/** The amounts and times of day in a text: "€65", "5pm" and "17:00" as `65` and `17:00`. */
export function facts(s: string): Set<string> {
  const times = [...s.matchAll(TIME)].map((m) =>
    m[3] ? `${(Number(m[1]) % 12) + (m[3].toLowerCase() === "p" ? 12 : 0)}:${m[2] ?? "00"}` : `${Number(m[4])}:${m[5]}`,
  );
  return new Set([...[...amounts(s)].map(String), ...times]);
}
