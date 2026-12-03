// Memory's facts (design §7, decided 2026-12-02): one row per fact, after Muse's memory.claims. A fact is tied to its
// bullet on a page by its exact text, nothing else. (Search over them, and expiry, come with step 2.)
import { newId } from "../core/ids.ts";
import type { Db } from "../db/database.ts";

export const FACT_TYPES = ["fact", "preference", "event", "relationship", "boundary", "correction"] as const;
export const CONFIDENCES = ["high", "medium", "low"] as const;
export type FactType = (typeof FACT_TYPES)[number];
export type Confidence = (typeof CONFIDENCES)[number];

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
  status: "active" | "superseded" | "retracted";
  reinforced_at: number | null;
}

export class Facts {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  add(
    f: Pick<Fact, "type" | "confidence" | "text" | "quote" | "page"> & Partial<Pick<Fact, "chat_id" | "message_id" | "replaces">>,
  ): string {
    const id = newId();
    this.db
      .query(
        "INSERT INTO facts (id, at, type, confidence, text, quote, chat_id, message_id, page, replaces) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, this.now(), f.type, f.confidence, f.text, f.quote, f.chat_id ?? null, f.message_id ?? null, f.page, f.replaces ?? null);
    return id;
  }

  /** The active fact with this exact text on this page, if any (a fact said again isn't a new one). */
  active(text: string, page: string): Fact | undefined {
    return (
      (this.db.query("SELECT * FROM facts WHERE text = ? AND page = ? AND status = 'active' LIMIT 1").get(text, page) as Fact | null) ??
      undefined
    );
  }

  reinforce(id: string): void {
    this.db.query("UPDATE facts SET reinforced_at = ? WHERE id = ?").run(this.now(), id);
  }

  /** Facts no longer true or no longer wanted: superseded by a newer one, or retracted (the user removed the bullet). */
  setStatus(ids: string[], status: "superseded" | "retracted"): void {
    for (const id of ids) this.db.query("UPDATE facts SET status = ? WHERE id = ?").run(status, id);
  }

  /** The active facts on a page whose text is one of `texts` (bullet texts, markers already stripped). */
  onPage(page: string, texts: string[]): Fact[] {
    if (!texts.length) return [];
    const wanted = new Set(texts);
    return (this.db.query("SELECT * FROM facts WHERE page = ? AND status = 'active'").all(page) as Fact[]).filter((f) =>
      wanted.has(f.text),
    );
  }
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
