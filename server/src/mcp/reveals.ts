import type { Db } from "../db/database.ts";

/** A revealed tool unused for this many of the chat's user turns is hidden again (design §15, I10). */
export const UNUSED_TURNS = 5;
/** At most this many revealed tools per chat; the least recently used go first. */
export const MAX_REVEALED = 40;
/** A revealed tool unused this long is hidden again, whatever the chat's turns (chats nobody comes back to). */
export const UNUSED_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 60 * 1000;

/**
 * Tools an app keeps behind `find_tools` (more than 50 of them, I8), revealed in one chat (I9): they belong to
 * the chat, not to an MCP connection, so the main chat, which never ends, keeps only what it's been using
 * (I10). Only what the model sees changes; accounts and connections are untouched.
 */
export class Reveals {
  private listeners: Array<(chatId: string) => void> = [];
  private swept = 0;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** Called with the chat whose revealed tools changed. */
  onChange(fn: (chatId: string) => void): void {
    this.listeners.push(fn);
  }

  /** The chat's revealed tools. */
  revealed(chatId: string): Set<string> {
    const rows = this.db.query("SELECT tool FROM chat_tool_reveals WHERE chat_id = ?").all(chatId) as Array<{ tool: string }>;
    return new Set(rows.map((r) => r.tool));
  }

  /** Every tool revealed in some chat (an engine with one MCP connection for every chat lists these). */
  revealedAnywhere(): Set<string> {
    this.sweep();
    const rows = this.db.query("SELECT DISTINCT tool FROM chat_tool_reveals").all() as Array<{ tool: string }>;
    return new Set(rows.map((r) => r.tool));
  }

  /** Reveals tools in a chat (revealing counts as using them); returns the ones that weren't revealed yet. */
  reveal(chatId: string, tools: string[]): string[] {
    if (!tools.length) return [];
    const before = this.revealed(chatId);
    const turn = this.turns(chatId);
    this.db.transaction(() => {
      for (const tool of tools)
        this.db
          .query(
            "INSERT INTO chat_tool_reveals (chat_id, tool, last_used, used_at) VALUES (?, ?, ?, ?) ON CONFLICT(chat_id, tool) DO UPDATE SET last_used = excluded.last_used, used_at = excluded.used_at",
          )
          .run(chatId, tool, turn, this.now());
      // Over the cap: the least recently used go, never one revealed just now.
      const keep = new Set(tools);
      const rows = this.db
        .query("SELECT tool FROM chat_tool_reveals WHERE chat_id = ? ORDER BY last_used DESC, rowid DESC")
        .all(chatId) as Array<{ tool: string }>;
      let kept = 0;
      for (const r of rows) {
        if (keep.has(r.tool) || kept < MAX_REVEALED - keep.size) {
          if (!keep.has(r.tool)) kept++;
          continue;
        }
        this.db.query("DELETE FROM chat_tool_reveals WHERE chat_id = ? AND tool = ?").run(chatId, r.tool);
      }
    })();
    const added = tools.filter((t) => !before.has(t));
    if (added.length || this.revealed(chatId).size !== before.size) this.changed(chatId);
    return added;
  }

  /** A revealed tool was used in this chat: it stays for another UNUSED_TURNS turns. */
  used(chatId: string, tool: string): void {
    this.db
      .query("UPDATE chat_tool_reveals SET last_used = ?, used_at = ? WHERE chat_id = ? AND tool = ?")
      .run(this.turns(chatId), this.now(), chatId, tool);
  }

  /** A turn the user started has ended: tools unused for UNUSED_TURNS of them are hidden again. */
  endUserTurn(chatId: string): void {
    this.db
      .query("INSERT INTO chat_tool_turns (chat_id, turns) VALUES (?, 1) ON CONFLICT(chat_id) DO UPDATE SET turns = turns + 1")
      .run(chatId);
    const turn = this.turns(chatId);
    // Revealed or used during turn t; after turns t+1 … t+UNUSED_TURNS without use, gone.
    const r = this.db.query("DELETE FROM chat_tool_reveals WHERE chat_id = ? AND last_used < ?").run(chatId, turn - UNUSED_TURNS);
    if (r.changes) this.changed(chatId);
  }

  /** The engine compacted the chat: tools unused since the previous compaction go with what it summarized. */
  compacted(chatId: string): void {
    const turn = this.turns(chatId);
    const since =
      (
        this.db.query("SELECT checkpoint_turn FROM chat_tool_turns WHERE chat_id = ?").get(chatId) as {
          checkpoint_turn: number;
        } | null
      )?.checkpoint_turn ?? 0;
    const r = this.db.query("DELETE FROM chat_tool_reveals WHERE chat_id = ? AND last_used < ?").run(chatId, since);
    this.db
      .query(
        "INSERT INTO chat_tool_turns (chat_id, checkpoint_turn) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET checkpoint_turn = excluded.checkpoint_turn",
      )
      .run(chatId, turn);
    if (r.changes) this.changed(chatId);
  }

  /** The hidden tools a schedule's runs used (revealed when it runs again, I10). */
  scheduleTools(scheduleId: string): string[] {
    const rows = this.db.query("SELECT tool FROM schedule_tools WHERE schedule_id = ? ORDER BY tool").all(scheduleId) as Array<{
      tool: string;
    }>;
    return rows.map((r) => r.tool);
  }

  /** What the schedule's last run used (not everything any run ever used, which would only grow). */
  rememberForSchedule(scheduleId: string, tools: string[]): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM schedule_tools WHERE schedule_id = ?").run(scheduleId);
      for (const tool of tools.slice(0, MAX_REVEALED))
        this.db.query("INSERT OR IGNORE INTO schedule_tools (schedule_id, tool) VALUES (?, ?)").run(scheduleId, tool);
    })();
  }

  /** Hides tools nobody used for UNUSED_MS, in every chat (at most once an hour). */
  private sweep(): void {
    if (this.now() - this.swept < SWEEP_EVERY_MS) return;
    this.swept = this.now();
    const gone = this.db.query("DELETE FROM chat_tool_reveals WHERE used_at < ? RETURNING chat_id").all(this.now() - UNUSED_MS) as Array<{
      chat_id: string;
    }>;
    for (const chatId of new Set(gone.map((r) => r.chat_id))) this.changed(chatId);
  }

  private turns(chatId: string): number {
    return (this.db.query("SELECT turns FROM chat_tool_turns WHERE chat_id = ?").get(chatId) as { turns: number } | null)?.turns ?? 0;
  }

  private changed(chatId: string) {
    for (const fn of this.listeners) fn(chatId);
  }
}
