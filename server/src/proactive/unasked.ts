import type { ChatStore } from "../chats/chat-store.ts";
import type { Db } from "../db/database.ts";
import { localTime, localToInstant } from "../schedules/recurrence.ts";

const MINUTE = 60_000;
/** The most messages a day nobody asked for: a ceiling the setting can only lower. */
export const MAX_PER_DAY = 3;
/** Local hours they may arrive in. */
export const FIRST_HOUR = 9;
export const LAST_HOUR = 21;
export const APART_MS = 180 * MINUTE;
/** The main chat has been quiet this long: nothing cuts into a conversation. */
export const QUIET_MS = 30 * MINUTE;
/** This many in a row without a reaction: one a day at most, until the person reacts. */
export const IGNORED_BEFORE_ONE_A_DAY = 3;

interface Row {
  id: string;
  source: string;
  /** brief: what a morning brief said. Used up as a source; no message of its own, so in no count or gap. */
  kind: "look" | "date" | "brief";
  pass_id: string | null;
  text: string;
  prepared: string | null;
  sent_at: number;
  tapped_at: number | null;
  agent_told: number;
  counted: number;
}

/**
 * The messages the assistant sent without being asked, and every rule about when the next one may go: a day's number,
 * the hours, the gaps, one per source for good, fewer when they go unanswered. The rules are here, not in a prompt.
 */
export class Unasked {
  constructor(
    private readonly db: Db,
    private readonly chats: ChatStore,
    private readonly timeZone: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the day's number is used up. */
  full(perDay: number): boolean {
    const tz = this.timeZone();
    const day = dayOf(this.now(), tz);
    const cap = Math.min(perDay, MAX_PER_DAY, this.ignored() ? 1 : MAX_PER_DAY);
    return this.latest(MAX_PER_DAY).filter((r) => dayOf(r.sent_at, tz) === day).length >= cap;
  }

  /** When the next may go, from now on; undefined: not today. */
  nextAt(perDay: number): number | undefined {
    const now = this.now();
    const tz = this.timeZone();
    const day = dayOf(now, tz);
    if (this.full(perDay)) return undefined;
    const rows = this.latest(MAX_PER_DAY);
    const spoke = this.db
      .query("SELECT MAX(created_at) at FROM messages WHERE chat_id = ? AND hidden = 0")
      .get(this.chats.mainChatId()) as {
      at: number | null;
    };
    const at = Math.max(
      now,
      localToInstant(`${day}T${String(FIRST_HOUR).padStart(2, "0")}:00`, tz),
      (rows[0]?.sent_at ?? 0) + APART_MS,
      // Its own last message isn't a conversation going on.
      spoke.at !== null && spoke.at !== rows[0]?.sent_at ? spoke.at + QUIET_MS : 0,
    );
    return at < localToInstant(`${day}T${LAST_HOUR}:00`, tz) ? at : undefined;
  }

  /** Whether the last ones all went by without a word or a tap before the next. */
  ignored(): boolean {
    const rows = this.db
      .query("SELECT * FROM unasked_messages WHERE kind = 'look' ORDER BY sent_at DESC, id DESC LIMIT ?")
      .all(IGNORED_BEFORE_ONE_A_DAY) as Row[];
    if (rows.length < IGNORED_BEFORE_ONE_A_DAY) return false;
    return rows.every((r, i) => !this.reacted(r, rows[i - 1]));
  }

  /** Whether the person opened it or wrote in the main chat, before the next one came. */
  private reacted(r: Row, next?: Row): boolean {
    if (r.tapped_at !== null) return true;
    return !!this.db
      .query("SELECT 1 FROM messages WHERE chat_id = ? AND author = 'user' AND hidden = 0 AND created_at > ? AND created_at <= ? LIMIT 1")
      .get(this.chats.mainChatId(), r.sent_at, next?.sent_at ?? Number.MAX_SAFE_INTEGER);
  }

  /**
   * How many were sent, and how many the person reacted to, that no app has counted yet: numbers only, each handed out
   * once, so two devices don't count one twice. `since`: when this device began sharing; earlier ones stay uncounted.
   */
  takeCounts(since: number): { delivered: number; noticed: number } {
    return this.db.transaction(() => {
      const rows = this.db
        .query("SELECT * FROM unasked_messages WHERE kind = 'look' AND sent_at >= ? ORDER BY sent_at DESC, id DESC LIMIT 100")
        .all(since) as Row[];
      const taken = { delivered: 0, noticed: 0 };
      rows.forEach((r, i) => {
        const state = this.reacted(r, rows[i - 1]) ? 2 : 1;
        if (state <= r.counted) return;
        if (!r.counted) taken.delivered++;
        if (state === 2) taken.noticed++;
        this.db.query("UPDATE unasked_messages SET counted = ? WHERE id = ?").run(state, r.id);
      });
      return taken;
    })();
  }

  used(source: string): boolean {
    return !!this.db.query("SELECT 1 FROM unasked_messages WHERE source = ?").get(source);
  }

  /** A message of its own was about this; not only named in a brief. */
  raised(source: string): boolean {
    return !!this.db.query("SELECT 1 FROM unasked_messages WHERE source = ? AND kind = 'look'").get(source);
  }

  /** Whether this look has sent its one. */
  sentBy(passId: string): boolean {
    return !!this.db.query("SELECT 1 FROM unasked_messages WHERE pass_id = ?").get(passId);
  }

  /** Why this one may not go now, or undefined. */
  refusal(m: { source: string; passId: string }, perDay: number): string | undefined {
    if (this.sentBy(m.passId)) return "One message a look, and this one's has gone. Finish now.";
    if (this.used(m.source)) return "They've already had a message about this. Never twice: pick something else, or send nothing.";
    const at = this.nextAt(perDay);
    return at === undefined || at > this.now() ? "No message may go now (the day's number, the hours or the gap). Finish now." : undefined;
  }

  /**
   * Posts one in the main chat, or says why not. Every rule is checked here, at the moment it goes: the person may have
   * written since the look began.
   */
  post(m: { source: string; passId: string; text: string; prepared?: string }, perDay: number): { id: string } | { refused: string } {
    const refused = this.refusal(m, perDay);
    return refused ? { refused } : this.put(m);
  }

  /** Posts one that `refusal` let through a moment ago, when something was done for it since (its draft saved). */
  put(m: { source: string; passId: string; text: string; prepared?: string }): { id: string } {
    return this.db.transaction(() => {
      const message = this.chats.addMessage(this.chats.mainChatId(), "agent", [{ type: "text", text: m.text }]);
      // A brief may have told of the same thing in that moment: its row stays, and this one gets a name of its own.
      const source = this.used(m.source) ? `look:${message.id}` : m.source;
      this.record({ ...m, source, id: message.id, kind: "look", at: message.createdAt });
      return { id: message.id };
    })();
  }

  /** One of the server's own questions, about all of `others` too. All of it or nothing: none is asked about again. */
  ask(m: { source: string; passId: string; text: string; prepared: string }, others: string[], asked?: () => void): { id: string } {
    return this.db.transaction(() => {
      const { id } = this.put(m);
      this.briefSaid(id, "", others);
      asked?.();
      return { id };
    })();
  }

  /** A remembered date the check-in told the person about: it counts toward the day's number. */
  dateTold(messageId: string, text: string, sources: string[] = []): void {
    this.record({ id: messageId, source: `dates:${messageId}`, kind: "date", text, at: this.now() });
    // The mails it was about: no look brings one up again.
    this.briefSaid(messageId, "", sources);
  }

  /** The person opened its notification: a reaction, as an answer is. Any other message's id does nothing. */
  tapped(messageId: string): void {
    this.db.query("UPDATE unasked_messages SET tapped_at = ? WHERE id = ? AND tapped_at IS NULL").run(this.now(), messageId);
  }

  /** What a morning brief told the person: its text, and what it was about, which no look brings up again. */
  briefSaid(runId: string, text: string, sources: string[]): void {
    const add = this.db.query(
      "INSERT OR IGNORE INTO unasked_messages (id, source, kind, text, sent_at, agent_told) VALUES (?1, ?1, 'brief', ?2, ?3, 1)",
    );
    this.db.transaction(() => {
      add.run(`brief:${runId}`, text, this.now());
      for (const s of new Set(sources)) add.run(s, "", this.now());
    })();
  }

  /** What the briefs of the last days said. */
  briefs(since: number): string[] {
    const rows = this.db
      .query("SELECT text FROM unasked_messages WHERE kind = 'brief' AND text != '' AND sent_at >= ? ORDER BY sent_at")
      .all(since);
    return (rows as Row[]).map((r) => r.text);
  }

  private record(m: { id: string; source: string; kind: Row["kind"]; passId?: string; text: string; prepared?: string; at: number }): void {
    this.db
      .query("INSERT INTO unasked_messages (id, source, kind, pass_id, text, prepared, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(m.id, m.source, m.kind, m.passId ?? null, m.text, m.prepared ?? null, m.at);
  }

  latest(limit: number): Row[] {
    return this.db.query("SELECT * FROM unasked_messages WHERE kind != 'brief' ORDER BY sent_at DESC, id DESC LIMIT ?").all(limit) as Row[];
  }

  /**
   * What the main chat's agent hasn't been told about its own unasked messages: what it had prepared for each. Once.
   * `questions`: all of them are the server's own (questions.ts).
   */
  takeAgentNotes(): { sent: string[]; prepared: string[]; questions: boolean } {
    const rows = this.db
      .query("UPDATE unasked_messages SET agent_told = 1 WHERE kind = 'look' AND agent_told = 0 RETURNING *")
      .all() as Row[];
    return {
      sent: rows.map((r) => `You sent this without being asked: “${r.text.replace(/\s+/g, " ").slice(0, 200)}”`),
      prepared: rows.flatMap((r) => (r.prepared ? [r.prepared] : [])),
      questions: rows.every((r) => !!r.pass_id?.startsWith(QUESTION)),
    };
  }
}

/** The pass of a question the server asked itself. */
export const QUESTION = "question ";

export function dayOf(ms: number, tz: string): string {
  const t = localTime(ms, tz);
  return `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
}
