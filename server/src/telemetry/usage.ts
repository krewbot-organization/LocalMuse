// Token usage (design §21, decisions of 2026-11-22): what each model call used, kept per day for Settings → Usage,
// and each chat's context after its last call (what compaction is measured against). The same events feed the
// metrics pushed to Prometheus (metrics.ts). Numbers, engines, models and chat ids only: never what was said.
// Friend sessions are counted too, with their source (friends.md, 2026-11-25), never with a chat id or content.
import type { Db } from "../db/database.ts";
import type { EngineId, Generation } from "../runtime/types.ts";

/** The most context either engine keeps before compacting (decision of 2026-11-22); each chat's own point is its engine's. */
export const COMPACT_AT = 200_000;

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelUsage extends Tokens {
  engine: EngineId;
  model: string;
}

export interface ChatContext {
  chatId: string;
  title: string;
  engine: EngineId;
  model: string;
  /** Tokens in the chat's context after its last model call. */
  tokens: number;
  /**
   * Its context at the first call of its session or after its last compaction: the instructions, tools, memory and
   * summary a compaction keeps. Null until that call.
   */
  base: number | null;
  compactions: number;
  /** Where its engine compacts it, as the engine last said; null: not known yet. */
  compactAt: number | null;
  updatedAt: number;
}

const CONTEXTS = `SELECT c.chat_id AS chatId, chats.title AS title, c.engine, c.model, c.tokens, c.base, c.compactions,
  c.compact_at AS compactAt, c.updated_at AS updatedAt FROM chat_context c JOIN chats ON chats.id = c.chat_id`;

/** Settings → Usage lists at most this many chats, the most recently used. */
export const MAX_CHATS = 50;

export type TurnResult = "complete" | "failed" | "stopped";

/** Told of each event as it happens (the metrics). */
/** Whose run it was, when it isn't the owner's own: `friends` (a friend session, friends.md). */
export type UsageSource = "friends";

/** What friend sessions used over a period: tokens, and how many runs. */
export interface FriendsUsage extends Tokens {
  runs: number;
}

export interface UsageListener {
  generation(engine: EngineId, model: string, tokens: Tokens, source?: UsageSource): void;
  compacted(chatId: string, engine: EngineId, tokensBefore: number): void;
  turn(engine: EngineId, result: TurnResult, seconds: number, source?: UsageSource): void;
}

export function tokensOf(g: Generation): Tokens {
  const n = (k: string) => g.usage[k] ?? 0;
  // OpenCode reports reasoning apart from output (Claude's output already includes its thinking).
  return {
    input: n("input"),
    output: n("output") + n("reasoning"),
    cacheRead: n("cache_read_input_tokens"),
    cacheWrite: n("cache_creation_input_tokens"),
  };
}

export class Usage {
  private readonly listeners: UsageListener[] = [];
  private days?: { timeZone: string; format: Intl.DateTimeFormat };

  constructor(
    private readonly db: Db,
    /** The user's time zone: "today" is theirs. */
    private readonly timeZone: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  listen(l: UsageListener) {
    this.listeners.push(l);
  }

  /**
   * One model call finished. `chatId`: in that chat's own session, which this call's context is then; a background
   * run (a check-in, a schedule's pass) has its own session, so only its tokens count.
   */
  generation(engine: EngineId, g: Generation, chatId?: string, source?: UsageSource) {
    const t = tokensOf(g);
    this.db.transaction(() => {
      this.record(engine, g.model, t, chatId);
      if (source === "friends")
        this.db
          .query(
            `INSERT INTO usage_friends_daily (day, input, output, cache_read, cache_write) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (day) DO UPDATE SET input = input + excluded.input, output = output + excluded.output,
               cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`,
          )
          .run(this.day(), t.input, t.output, t.cacheRead, t.cacheWrite);
    })();
    for (const l of this.listeners) l.generation(engine, g.model, t, source);
  }

  private record(engine: EngineId, model: string, t: Tokens, chatId?: string) {
    this.db
      .query(
        `INSERT INTO usage_daily (day, engine, model, input, output, cache_read, cache_write) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, engine, model) DO UPDATE SET input = input + excluded.input, output = output + excluded.output,
           cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write`,
      )
      .run(this.day(), engine, model, t.input, t.output, t.cacheRead, t.cacheWrite);
    if (!chatId) return;
    // Everything the call read, plus what it wrote: the context the next call starts from.
    const context = t.input + t.cacheRead + t.cacheWrite + t.output;
    this.db
      .query(
        `INSERT INTO chat_context (chat_id, engine, model, tokens, base, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (chat_id) DO UPDATE SET engine = excluded.engine, model = excluded.model, tokens = excluded.tokens,
           base = MIN(COALESCE(chat_context.base, excluded.tokens), excluded.tokens), updated_at = excluded.updated_at`,
      )
      // The base is the first call's context, and drops with it (a fresh start, a new session).
      .run(chatId, engine, model, context, context, this.now());
  }

  /** The engine compacted the chat's context. */
  compacted(chatId: string, engine: EngineId) {
    const before = this.context(chatId)?.tokens ?? 0;
    // Counted even before the chat's first recorded call (an engine compacting a session it brought along).
    this.db
      .query(
        `INSERT INTO chat_context (chat_id, engine, model, tokens, compactions, updated_at) VALUES (?, ?, '', 0, 1, ?)
         ON CONFLICT (chat_id) DO UPDATE SET compactions = compactions + 1, base = NULL`,
      )
      .run(chatId, engine, this.now());
    for (const l of this.listeners) l.compacted(chatId, engine, before);
  }

  /** Where the engine compacts this chat's session (it can change with the model). */
  compactsAt(chatId: string, tokens: number) {
    this.db.query("UPDATE chat_context SET compact_at = ? WHERE chat_id = ?").run(tokens, chatId);
  }

  turn(engine: EngineId, result: TurnResult, seconds: number, source?: UsageSource) {
    if (source === "friends")
      this.db
        .query("INSERT INTO usage_friends_daily (day, runs) VALUES (?, 1) ON CONFLICT (day) DO UPDATE SET runs = runs + 1")
        .run(this.day());
    for (const l of this.listeners) l.turn(engine, result, seconds, source);
  }

  /** Chats (archived ones too; not workers') whose context on `engine` is over `tokens`. */
  longerThan(engine: EngineId, tokens: number): string[] {
    return (
      this.db
        .query(
          `SELECT c.chat_id AS chatId FROM chat_context c JOIN chats ON chats.id = c.chat_id
           WHERE c.engine = ? AND c.tokens > ? AND chats.parent_chat_id IS NULL`,
        )
        .all(engine, tokens) as Array<{ chatId: string }>
    ).map((r) => r.chatId);
  }

  context(chatId: string): ChatContext | undefined {
    return (this.db.query(`${CONTEXTS} WHERE c.chat_id = ?`).get(chatId) as ChatContext | null) ?? undefined;
  }

  /**
   * Chats not archived, the most recently used first: at most `limit`, used since `since` (ms). Workers' chats
   * only `withWorkers` (the metrics): the user's list shows the chats they see (Usage ripple of workers).
   */
  contexts(o: { limit?: number; since?: number; withWorkers?: boolean } = {}): ChatContext[] {
    return this.db
      .query(
        `${CONTEXTS} WHERE chats.archived = 0 ${o.withWorkers ? "" : "AND chats.parent_chat_id IS NULL"} AND c.updated_at >= ? ORDER BY c.updated_at DESC LIMIT ?`,
      )
      .all(o.since ?? 0, o.limit ?? MAX_CHATS) as ChatContext[];
  }

  /** Tokens by engine and model: today's, and this month's (the user's calendar). */
  totals(): { today: ModelUsage[]; month: ModelUsage[] } {
    const day = this.day();
    // Days are YYYY-MM-DD, so a month is a range of the primary key; the most used model first.
    const sum = (from: string, to: string) =>
      this.db
        .query(
          `SELECT engine, model, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead,
             SUM(cache_write) AS cacheWrite FROM usage_daily WHERE day >= ? AND day <= ? GROUP BY engine, model
             ORDER BY SUM(input + output) DESC`,
        )
        .all(from, to) as ModelUsage[];
    return { today: sum(day, day), month: sum(`${day.slice(0, 7)}-01`, `${day.slice(0, 7)}-31`) };
  }

  /** What friend sessions used today and this month: part of totals(), shown on its own line. */
  friendsTotals(): { today: FriendsUsage; month: FriendsUsage } {
    const day = this.day();
    const sum = (from: string, to: string) =>
      this.db
        .query(
          `SELECT COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output, COALESCE(SUM(cache_read), 0) AS cacheRead,
             COALESCE(SUM(cache_write), 0) AS cacheWrite, COALESCE(SUM(runs), 0) AS runs FROM usage_friends_daily WHERE day >= ? AND day <= ?`,
        )
        .get(from, to) as FriendsUsage;
    return { today: sum(day, day), month: sum(`${day.slice(0, 7)}-01`, `${day.slice(0, 7)}-31`) };
  }

  /** YYYY-MM-DD in the user's time zone. */
  private day(): string {
    const timeZone = this.timeZone();
    if (this.days?.timeZone !== timeZone)
      this.days = { timeZone, format: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }) };
    return this.days.format.format(this.now());
  }
}

/** A model id's name where its form says it: Anthropic's ("claude-opus-5-5" → "Claude Opus 5.5"). */
export function modelName(id: string): string | undefined {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(id);
  if (!m) return undefined;
  return `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}
