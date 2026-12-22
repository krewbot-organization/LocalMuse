import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import type { EngineId } from "../runtime/types.ts";
import type { ChatContext } from "../telemetry/usage.ts";

const log = logger("idle-compaction");

/** A chat untouched this long is idle. */
export const IDLE_AFTER_MS = 30 * 60_000;
/** How full its context must be, of where its engine compacts it: a model the person runs re-reads a long chat slowly. */
export const IDLE_SHARE = { local: 0.5, cloud: 0.8 };
const CHECK_EVERY_MS = 5 * 60_000;

export interface IdleCompactionDeps {
  /** The chats' contexts (Usage.contexts). */
  contexts(): ChatContext[];
  /** The chat is on the stable context. */
  stable(chatId: string): boolean;
  /** The engine chats run on now. */
  engine(): EngineId | undefined;
  /** A model the person runs. */
  local(): boolean;
  /** The model provider's usage limit holds (a Claude subscription's): nothing more is spent on it. */
  limited(): boolean;
  /** On a Mac: plugged in, or above half its battery. */
  power(): Promise<boolean>;
  /** Compacts the chat if nothing runs in it (TurnRunner.compactIdle): whether it did. */
  compact(chatId: string): Promise<boolean>;
  now?: () => number;
}

/**
 * Idle compaction (the stable context; OpenCode only, the Claude engine can't compact on request): a chat idle for
 * IDLE_AFTER_MS whose context is past its share of the compaction point is compacted in the background, one at a
 * time, so the next message doesn't wait for it. Never while a reply or worker runs in it, a person's message stops it
 * (tried again at a later check), and it's skipped while the model's limit holds or a Mac is low on battery.
 */
export class IdleCompaction {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private listeners: Array<(chatId: string) => void> = [];

  constructor(private readonly d: IdleCompactionDeps) {}

  start(): void {
    this.timer ??= setInterval(() => void this.check(), CHECK_EVERY_MS);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Called after a chat was compacted here (a model the person runs reads its new start ahead: runtime/local). */
  onCompacted(fn: (chatId: string) => void): void {
    this.listeners.push(fn);
  }

  /**
   * The chats due now. Only what came since the chat's base counts (its context at the first call of its session or
   * after its last compaction): a summary can't shorten the instructions, tools, memory and summary it keeps, so a
   * chat is due when its new part fills its share of the room between that base and the compaction point.
   */
  due(): ChatContext[] {
    if (this.d.engine() !== "opencode" || this.d.limited()) return [];
    const now = (this.d.now ?? Date.now)();
    const share = this.d.local() ? IDLE_SHARE.local : IDLE_SHARE.cloud;
    return this.d
      .contexts()
      .filter(
        (c) =>
          c.engine === "opencode" &&
          !!c.compactAt &&
          c.base !== null &&
          c.compactAt > c.base &&
          c.tokens - c.base > share * (c.compactAt - c.base) &&
          now - c.updatedAt >= IDLE_AFTER_MS &&
          this.d.stable(c.chatId),
      );
  }

  /** Compacts the chats due, one at a time; the ones it did. */
  async check(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const done: string[] = [];
    try {
      for (const c of this.due()) {
        if (this.d.limited() || !(await this.d.power())) break;
        if (!(await this.d.compact(c.chatId))) continue;
        done.push(c.chatId);
        for (const fn of this.listeners) fn(c.chatId);
      }
    } catch (err) {
      log.warn("idle compaction check failed", { error: String(err) });
    } finally {
      this.running = false;
    }
    return done;
  }
}

/** On a Mac: on AC power or above 50% battery (pmset); true when it can't tell (a desktop Mac has no battery). */
export async function macPowerOk(): Promise<boolean> {
  try {
    const out = await new Response(
      Bun.spawn(lowPriority(["/usr/bin/pmset", "-g", "batt"]), { stdout: "pipe", stderr: "ignore" }).stdout,
    ).text();
    if (/'AC Power'/.test(out)) return true;
    const pct = out.match(/(\d+)%/);
    return !pct || Number(pct[1]) > 50;
  } catch {
    return true;
  }
}
