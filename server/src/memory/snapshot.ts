// The memory a model the person runs reads (providers with `local`). A Mac reads a prompt at a few hundred tokens a
// second and re-reads everything after the first changed token, so its instructions carry a snapshot of memory,
// taken again only after the nightly pass and when a conversation compacts; a page changed during the day reaches
// it as a short note at the end of the next message instead. Cloud models read memory live (instructions.ts).
import type { Wiki } from "./wiki.ts";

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
  const was = new Set(before.split("\n").map((l) => l.trimEnd()));
  const is = new Set(after.split("\n").map((l) => l.trimEnd()));
  const lines = [
    ...[...is].filter((l) => l.trim() && !was.has(l)).map((l) => `+ ${l}`),
    ...[...was].filter((l) => l.trim() && !is.has(l)).map((l) => `- ${l}`),
  ];
  return lines.length > NOTE_LINES
    ? [...lines.slice(0, NOTE_LINES), `(and ${lines.length - NOTE_LINES} more lines)`].join("\n")
    : lines.join("\n");
}
