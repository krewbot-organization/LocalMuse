// The memory a model the person runs reads (providers with `local`). A Mac reads a prompt at a few hundred tokens a
// second and re-reads everything after the first changed token, so its instructions carry a snapshot of memory,
// taken again only after the nightly pass and when a conversation compacts; a page changed during the day reaches
// it as a short note at the end of the next message instead. Cloud models read memory live (instructions.ts).
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeInside } from "../core/no-links.ts";
import { logger } from "../core/log.ts";
import type { Wiki } from "./wiki.ts";

const log = logger("snapshot");

/** Lines of a change said in a note, at most. */
const NOTE_LINES = 8;

export class MemorySnapshot {
  private taken?: { text: string; files: Map<string, string> };
  /** What each chat was last told of each file (the snapshot's, until a note says otherwise). */
  private told = new Map<string, Map<string, string>>();

  constructor(
    private readonly wiki: Wiki,
    /** The memory section as the instructions carry it. */
    private readonly section: () => string,
    /** The files it's made of. */
    private readonly files: () => string[],
  ) {}

  /** The memory section of the instructions, as of the snapshot. */
  text(): string {
    this.taken ??= { text: this.section(), files: new Map(this.files().map((f) => [f, this.wiki.read(f)])) };
    return this.taken.text;
  }

  /** Taken again (the nightly pass ran, or a conversation compacted): every chat reads it at its next turn. */
  refresh(): void {
    this.taken = undefined;
    this.told.clear();
  }

  /** Notes for a chat's next message: each memory file changed since the snapshot or the last note, with what changed. */
  notes(chatId: string): string[] {
    this.text();
    const told = this.told.get(chatId) ?? new Map(this.taken!.files);
    this.told.set(chatId, told);
    const out: string[] = [];
    for (const f of this.files()) {
      const now = this.wiki.read(f);
      const before = told.get(f) ?? "";
      if (now === before) continue;
      told.set(f, now);
      out.push(`Memory updated: ${f}\n${lineDiff(before, now)}`);
    }
    return out;
  }
}

/** The lines added (+) and removed (-), the first few. */
export function lineDiff(before: string, after: string): string {
  const lines = changedLines(before, after);
  return lines.length > NOTE_LINES
    ? [...lines.slice(0, NOTE_LINES), `(and ${lines.length - NOTE_LINES} more lines)`].join("\n")
    : lines.join("\n");
}

/** What a chat on the stable context keeps on disk: its memory as it started, and what it was told of each file since. */
interface Saved {
  text: string;
  told: Record<string, string>;
  takenAt: number;
}

/**
 * The stable context (settings.json model.stableContext): each chat's own memory snapshot, taken when it starts and
 * again only at its own compaction (and, for cloud models, the nightly pass), kept on disk so a restart keeps it. It's
 * sent as the request's first message (runtime/stable-request.ts), never stored in the conversation; changes since
 * reach the chat as notes at the end of a message. A chat with a snapshot is on the stable context: one started before
 * it was turned on keeps the old layout.
 */
export class ChatSnapshots {
  constructor(
    private readonly wiki: Wiki,
    private readonly section: () => string,
    private readonly files: () => string[],
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Whether the chat is on the stable context. */
  has(chatId: string): boolean {
    return !!this.load(chatId);
  }

  /** Takes the chat's snapshot now: as it starts, or again after its compaction. */
  take(chatId: string): void {
    const told = Object.fromEntries(this.files().map((f) => [f, this.wiki.read(f)]));
    this.save(chatId, { text: this.section(), told, takenAt: this.now() });
  }

  /** The chat's memory as its snapshot has it; undefined when it isn't on the stable context. */
  text(chatId: string): string | undefined {
    return this.load(chatId)?.text;
  }

  /** When its snapshot was taken. */
  takenAt(chatId: string): number | undefined {
    return this.load(chatId)?.takenAt;
  }

  /**
   * Notes for the chat's next message: each memory file changed since the snapshot or the last note, with what
   * changed; more than NOTE_LINES lines, it says to read the file again (a cut list would leave the model guessing).
   */
  notes(chatId: string): string[] {
    const saved = this.load(chatId);
    if (!saved) return [];
    const out: string[] = [];
    for (const f of this.files()) {
      const now = this.wiki.read(f);
      const before = saved.told[f] ?? "";
      if (now === before) continue;
      saved.told[f] = now;
      const diff = changedLines(before, now);
      out.push(diff.length > NOTE_LINES ? `Memory updated: ${f} changed a lot: re-read ${f}` : `Memory updated: ${f}\n${diff.join("\n")}`);
    }
    if (out.length) this.save(chatId, saved);
    return out;
  }

  /** Every chat's taken again (the nightly pass ran, for cloud models). */
  retakeAll(): void {
    for (const f of readdirSync(this.dir)) if (f.endsWith(".json")) this.take(f.slice(0, -5));
  }

  /** Drops the snapshots of chats that are gone. */
  prune(exists: (chatId: string) => boolean): void {
    for (const f of readdirSync(this.dir)) {
      const id = f.endsWith(".json") ? f.slice(0, -5) : undefined;
      if (id && !exists(id)) rmSync(join(this.dir, f), { force: true });
    }
  }

  private load(chatId: string): Saved | undefined {
    if (!SAFE_ID.test(chatId)) return undefined;
    try {
      return JSON.parse(readFileSync(join(this.dir, `${chatId}.json`), "utf8")) as Saved;
    } catch {
      return undefined;
    }
  }

  private save(chatId: string, saved: Saved): void {
    if (!SAFE_ID.test(chatId)) return;
    try {
      writeInside(this.dir, `${chatId}.json`, JSON.stringify(saved), 0o600);
    } catch (err) {
      log.warn("couldn't save a chat's memory snapshot", { error: String(err) });
    }
  }
}

/** Chat ids are generated: anything else never names a file. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** The lines added (+) and removed (-). */
function changedLines(before: string, after: string): string[] {
  const was = new Set(before.split("\n").map((l) => l.trimEnd()));
  const is = new Set(after.split("\n").map((l) => l.trimEnd()));
  return [
    ...[...is].filter((l) => l.trim() && !was.has(l)).map((l) => `+ ${l}`),
    ...[...was].filter((l) => l.trim() && !is.has(l)).map((l) => `- ${l}`),
  ];
}
