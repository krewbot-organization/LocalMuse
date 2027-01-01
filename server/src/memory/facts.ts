// Memory's facts (design §7, decided 2026-12-02): one row per fact, after Muse's memory.claims. A fact is tied to its
// bullet on a page by its exact text, nothing else. facts_fts is written with the row, so search is never stale.
import { toFtsQuery } from "../chats/chat-store.ts";
import { newId } from "../core/ids.ts";
import type { Db } from "../db/database.ts";

export const FACT_TYPES = ["fact", "preference", "event", "relationship", "boundary", "correction"] as const;
export const CONFIDENCES = ["high", "medium", "low"] as const;
export type FactType = (typeof FACT_TYPES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type FactStatus = "active" | "superseded" | "expired" | "retracted";

export interface Fact {
  id: string;
  at: number;
  type: FactType;
  confidence: Confidence;
  text: string;
  quote: string;
  chat_id: string | null;
  message_id: string | null;
  page: string;
  replaces: string | null;
  status: FactStatus;
  /** A fact true only until then ("this week"): the nightly pass expires it and takes its bullet off. */
  valid_until: number | null;
  reinforced_at: number | null;
  /** The day it happens or is due (YYYY-MM-DD), for a date that matters to the person; each year when `yearly`. */
  on_day: string | null;
  yearly: number;
  /** The occurrence (YYYY-MM-DD) it was last mentioned for, ahead of the day. */
  told_for: string | null;
  /** The person asked not to hear about it again. */
  quiet: number;
  /** Whose it is: the account that said it ("" the owner's); null from before this was kept. */
  asker: string | null;
}

export type NewFact = Pick<Fact, "type" | "confidence" | "text" | "quote" | "page"> &
  Partial<Pick<Fact, "chat_id" | "message_id" | "replaces" | "valid_until" | "on_day" | "told_for" | "asker">> & { yearly?: boolean };

/** How far ahead a remembered date is mentioned. */
export const MENTION_DAYS = 14;

/** Line 1 of a page about somebody: "the user's sister". */
const RELATION =
  /(?<![\p{L}])(?:sister|brother|mother|father|mom|mum|dad|son|daughter|wife|husband|partner|girlfriend|boyfriend|friend|colleague|coworker|boss|neighbou?r|cousin|aunt|uncle|niece|nephew|grand\p{L}+|schwester|bruder|mutter|vater|sohn|tochter|frau|mann|freund\p{L}*|kolleg\p{L}*|chef|nachbar\p{L}*|sorella|fratello|madre|padre|figli[oa]|moglie|marito|amic[oa]|collega|s[oœ]ur|frère|mère|père|fils|fille|mari|ami|amie|collègue|herman[oa]|hij[oa]|espos[oa]|amig[oa])(?![\p{L}])/iu;

export class Facts {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  add(f: NewFact): string {
    const id = newId();
    this.db
      .query(
        "INSERT INTO facts (id, at, type, confidence, text, quote, chat_id, message_id, page, replaces, valid_until, on_day, yearly, told_for, asker) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        this.now(),
        f.type,
        f.confidence,
        f.text,
        f.quote,
        f.chat_id ?? null,
        f.message_id ?? null,
        f.page,
        f.replaces ?? null,
        f.valid_until ?? null,
        f.on_day ?? null,
        f.yearly ? 1 : 0,
        f.told_for ?? null,
        f.asker ?? null,
      );
    this.db.query("INSERT INTO facts_fts (text, fact_id) VALUES (?, ?)").run(f.text, id);
    return id;
  }

  get(id: string): Fact | undefined {
    return (this.db.query("SELECT * FROM facts WHERE id = ?").get(id) as Fact | null) ?? undefined;
  }

  /** The active fact with this exact text on this page, if any (a fact said again isn't a new one). */
  active(text: string, page: string): Fact | undefined {
    return (
      (this.db.query("SELECT * FROM facts WHERE text = ? AND page = ? AND status = 'active' LIMIT 1").get(text, page) as Fact | null) ??
      undefined
    );
  }

  /** The owner's latest active facts, newest first. */
  recent(limit: number): Fact[] {
    return this.db
      .query("SELECT * FROM facts WHERE status = 'active' AND quiet = 0 AND COALESCE(asker, '') = '' ORDER BY at DESC LIMIT ?")
      .all(limit) as Fact[];
  }

  /** All of the owner's active facts. */
  owners(): Fact[] {
    return this.db.query("SELECT * FROM facts WHERE status = 'active' AND COALESCE(asker, '') = ''").all() as Fact[];
  }

  /**
   * Names of the people around the person: what the pages about somebody are called (a relationship is on them, or line 1
   * says who it is). "name": also pages called like a full name. "person": every page, and
   * every capitalised word in what's remembered about the people around them, wherever it's kept.
   */
  people(wiki: { pages(): Array<{ page: string; title: string }> }, topic: "person" | "name" | "other"): string[] {
    const rows = this.db.query("SELECT page, text FROM facts WHERE type = 'relationship' AND status = 'active'").all() as Array<{
      page: string;
      text: string;
    }>;
    const related = new Set(rows.map((r) => r.page));
    return [
      ...wiki.pages().flatMap(({ page, title }) => {
        const names = [title.split(":")[0]!, ...(/\bAlso:\s*(.+)$/i.exec(title)?.[1] ?? "").replace(/\.$/, "").split(/[,;]/)];
        const person = related.has(page) || RELATION.test(title.slice(title.indexOf(":") + 1));
        // "Anna Rossi", with nothing on who she is.
        const named = /^\p{Lu}\p{L}+(?: \p{Lu}\p{L}+)+$/u.test(names[0]!.trim());
        return person || topic === "person" || (topic === "name" && named) ? names : [];
      }),
      ...(topic === "person" ? rows.flatMap((r) => r.text.match(/\p{Lu}[\p{L}\p{M}]+/gu) ?? []) : []),
    ].map((n) => n.trim());
  }

  /** Whether a page holds only what guests said. */
  guestsOnly(page: string): boolean {
    const r = this.db
      .query("SELECT COUNT(*) n, SUM(COALESCE(asker, '') = '') own FROM facts WHERE page = ? AND status = 'active'")
      .get(page) as { n: number; own: number | null };
    return r.n > 0 && !r.own;
  }

  /**
   * Active dated facts whose next day is from `today` to MENTION_DAYS after it, not yet mentioned for that day, and
   * not hushed: the check-in's "coming up". Days are the person's (YYYY-MM-DD).
   */
  comingUp(today: string): Array<Fact & { day: string }> {
    const last = addDays(today, MENTION_DAYS);
    return (
      (this.db.query("SELECT * FROM facts WHERE status = 'active' AND on_day IS NOT NULL AND quiet = 0 ORDER BY on_day").all() as Fact[])
        .map((f) => ({ ...f, day: nextDay(f.on_day!, !!f.yearly, today) }))
        // A day that isn't a real one (written some other way) is never brought up.
        .filter((f) => addDays(f.day, 0) === f.day && f.day >= today && f.day <= last && f.told_for !== f.day)
    );
  }

  /** Mentioned ahead of that day. */
  told(id: string, day: string): void {
    this.db.query("UPDATE facts SET told_for = ? WHERE id = ?").run(day, id);
  }

  /** The person asked not to hear about it again. */
  hush(id: string): void {
    this.db.query("UPDATE facts SET quiet = 1 WHERE id = ?").run(id);
  }

  reinforce(id: string): void {
    this.db.query("UPDATE facts SET reinforced_at = ? WHERE id = ?").run(this.now(), id);
  }

  /**
   * Facts no longer true or no longer wanted: superseded by a newer one, expired, or retracted (the user removed the
   * bullet). A retracted fact leaves search; the others stay findable, with their status.
   */
  setStatus(ids: string[], status: Exclude<FactStatus, "active">): void {
    for (const id of ids) {
      this.db.query("UPDATE facts SET status = ? WHERE id = ?").run(status, id);
      if (status === "retracted") this.db.query("DELETE FROM facts_fts WHERE fact_id = ?").run(id);
    }
  }

  /** The active facts on a page whose text is one of `texts` (bullet texts, markers already stripped). */
  onPage(page: string, texts: string[]): Fact[] {
    if (!texts.length) return [];
    const wanted = new Set(texts);
    return (this.db.query("SELECT * FROM facts WHERE page = ? AND status = 'active'").all(page) as Fact[]).filter((f) =>
      wanted.has(f.text),
    );
  }

  /** Active facts added after `since`. */
  addedSince(since: number): Fact[] {
    return this.db.query("SELECT * FROM facts WHERE at > ? AND status = 'active' ORDER BY at").all(since) as Fact[];
  }

  /** Active facts whose time ran out. */
  due(): Fact[] {
    return this.db
      .query("SELECT * FROM facts WHERE status = 'active' AND valid_until IS NOT NULL AND valid_until < ?")
      .all(this.now()) as Fact[];
  }

  /** memory_search: facts matching the words, best first, retracted ones never. */
  search(query: string, limit = 15): Fact[] {
    const match = toFtsQuery(query);
    if (!match) return [];
    return this.db
      .query("SELECT f.* FROM facts_fts s JOIN facts f ON f.id = s.fact_id WHERE facts_fts MATCH ? ORDER BY rank LIMIT ?")
      .all(match, limit) as Fact[];
  }

  /** The fact that replaced this one, if any. */
  replacedBy(id: string): Fact | undefined {
    return (this.db.query("SELECT * FROM facts WHERE replaces = ? LIMIT 1").get(id) as Fact | null) ?? undefined;
  }

  private matchingRows(matches: (s: string) => boolean, pages: string[]): Array<{ id: string }> {
    const rows = this.db.query("SELECT id, text, quote, page FROM facts").all() as Array<{
      id: string;
      text: string;
      quote: string;
      page: string;
    }>;
    return rows.filter((f) => matches(f.text) || matches(f.quote) || pages.includes(f.page));
  }

  /** How many facts hold the words, or are on a page about them (forget's plan). */
  matching(matches: (s: string) => boolean, pages: string[] = []): number {
    return this.matchingRows(matches, pages).length;
  }

  /** Forget (design §7): every fact that holds the words or is on a page about them, deleted with its search row. */
  forget(matches: (s: string) => boolean, pages: string[] = []): number {
    const gone = this.matchingRows(matches, pages);
    for (const f of gone) {
      this.db.query("DELETE FROM facts_fts WHERE fact_id = ?").run(f.id);
      this.db.query("UPDATE facts SET replaces = NULL WHERE replaces = ?").run(f.id);
      this.db.query("DELETE FROM facts WHERE id = ?").run(f.id);
    }
    return gone.length;
  }

  /**
   * A page changed by someone who isn't the pass (a reply, the nightly condense): facts of bullets that went are
   * superseded, new bullets become facts (from `from`), the first of them replacing the first that went.
   */
  track(page: string, change: { added: string[]; removed: string[] }, from: Partial<Pick<Fact, "chat_id" | "message_id">> = {}): void {
    const { added: changed, removed } = bulletChanges(change);
    // A line struck through (`~~Lives in Leith~~ (moved)`) says the fact is over: it ends the fact, it isn't a new one.
    const struck = changed.map(struckText).filter((t): t is string => !!t);
    const added = changed.filter((t) => !struckText(t));
    const gone = this.onPage(page, [...removed, ...struck]);
    this.setStatus(
      gone.map((f) => f.id),
      "superseded",
    );
    for (const [i, text] of added.entries()) {
      if (this.active(text, page)) continue;
      const old = i === 0 ? gone[0] : undefined;
      const id = this.add({
        type: "fact",
        confidence: "high",
        text,
        quote: "",
        page,
        ...from,
        ...(old ? { replaces: old.id } : {}),
        // A dated line reworded (a reply, the nightly condense) keeps its day, and whether it was said or hushed.
        ...(old?.on_day ? { on_day: old.on_day, yearly: !!old.yearly, told_for: old.told_for, asker: old.asker } : {}),
      });
      if (old?.quiet) this.hush(id);
    }
  }
}

/** A day (YYYY-MM-DD) moved by whole days. */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The day a fact is next on: its day, or for a yearly one this year's or next year's (29 February: the 28th). */
export function nextDay(on: string, yearly: boolean, today: string): string {
  if (!yearly) return on;
  const md = on.slice(5);
  // 29 February in a year without one: the 28th.
  const inYear = (y: number) => (md === "02-29" && addDays(`${y}-02-29`, 0) !== `${y}-02-29` ? `${y}-02-28` : `${y}-${md}`);
  const y = Number(today.slice(0, 4));
  return inYear(y) >= today ? inYear(y) : inYear(y + 1);
}

/** The text of a bullet struck through, `~~Lives in Leith~~ (moved)` → `Lives in Leith`; undefined when it isn't. */
export function struckText(text: string): string | undefined {
  const m = /^~~(.+?)~~/.exec(text.trim());
  return m ? m[1]!.trim() : undefined;
}

/** A page line's bullet text: `- Likes window seats` → `Likes window seats`; "" when it isn't a bullet. */
export function bulletText(line: string): string {
  const m = /^\s*[-*]\s+(.*)$/.exec(line);
  return m ? m[1]!.trim() : "";
}

/**
 * A commit's real changes to bullets: a bullet that was only moved (regrouped under a heading, reordered) shows as
 * both removed and added in a diff, and is neither.
 */
export function bulletChanges(change: { added: string[]; removed: string[] }): { added: string[]; removed: string[] } {
  const added = new Set(change.added.map(bulletText).filter(Boolean));
  const removed = new Set(change.removed.map(bulletText).filter(Boolean));
  return { added: [...added].filter((t) => !removed.has(t)), removed: [...removed].filter((t) => !added.has(t)) };
}
