import type { Db } from "../db/database.ts";
import type { TrackingItem } from "../protocol/models.ts";

/** How far back the assistant's own messages are looked through. */
export const TOLD_MS = 30 * 86_400_000;
const MAX_READ = 300;

/**
 * What the assistant told the owner on its own (its check-ins, watches and tasks): not its answers, which follow
 * something they wrote, and not what it said in a worker's or a guest's chat.
 */
export function ownMessages(db: Db, since: number): string[] {
  const rows = db
    .query(
      `SELECT parts FROM (
         SELECT m.id, m.author, m.parts, m.sender, LAG(m.author) OVER (PARTITION BY m.chat_id ORDER BY m.id) before
         FROM messages m JOIN chats c ON c.id = m.chat_id
         WHERE m.hidden = 0 AND m.author IN ('user', 'agent') AND c.parent_chat_id IS NULL AND COALESCE(c.asker, '') = ''
           AND m.created_at > ?1
       ) WHERE author = 'agent' AND COALESCE(sender, '') = '' AND before IS NOT 'user' AND parts LIKE '%"type":"text"%'
       ORDER BY id DESC LIMIT ?2`,
    )
    .all(since, MAX_READ) as Array<{ parts: string }>;
  return rows.map((m) =>
    (JSON.parse(m.parts) as Array<{ type: string; text?: string }>).flatMap((p) => (p.type === "text" && p.text ? [p.text] : [])).join(" "),
  );
}

const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu));
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

/**
 * The messages that already told of an item: they have at least half of its title's longer words, three or more; or one
 * of them and most of its status line's. A title with fewer than three such words is matched by its status only. In
 * doubt it wasn't told: once too often is better than lost.
 */
export function tellings(item: Pick<TrackingItem, "title" | "status">, messages: string[]): string[] {
  const title = words(item.title);
  const status = new Set([...words(item.status)].filter((w) => !title.has(w)));
  return messages.filter((m) => {
    const said = words(m);
    const t = shared(title, said);
    if (t >= 3 && t * 2 >= title.size) return true;
    const s = shared(status, said);
    return t >= 1 && s >= 4 && s >= status.size * 0.6;
  });
}

const AMOUNT = /[$€£¥]\s?(\d[\d.,]*)|(\d[\d.,]*)\s?(?:[$€£¥]|(?:EUR|USD|GBP|CHF)\b)/g;
const amounts = (s: string) => new Set([...s.matchAll(AMOUNT)].map((m) => (m[1] ?? m[2])!.replace(/[.,]+$/, "")));

/** Whether an item names an amount that none of these messages had. */
export function newAmount(item: Pick<TrackingItem, "title" | "status">, messages: string[]): boolean {
  const known = amounts(messages.join(" "));
  return [...amounts(`${item.title} ${item.status}`)].some((a) => !known.has(a));
}
