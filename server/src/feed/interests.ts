// "What I look for" on top of the Feed (feed-design.md): what the person wrote in MEMORY.md's Feed section, then the
// topics KrewBot worked out (topics.ts). One list for the page, the chat and the daily news, so what's shown is what's
// searched for.
import { RpcError } from "../core/errors.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { feedInterests, feedLines, withFeedEntries } from "../memory/feed-section.ts";
import type { MemoryPage } from "../memory/page.ts";
import type { FeedInterest } from "../protocol/models.ts";
import { type Topics, mainWords } from "./topics.ts";

/** Feed lines the assistant wrote after reading something from outside (kv, a JSON list): not searched for. */
const FROM_OUTSIDE = "feed.linesFromOutside";
const MAX_KEPT = 200;

const bare = (line: string) =>
  line
    .trim()
    .replace(/^[-*]\s*/, "")
    .trim();

export class Interests {
  constructor(
    private readonly db: Db,
    private readonly page: MemoryPage,
    readonly topics: () => Topics,
  ) {}

  /** MEMORY.md for the daily news: as it is, without the Feed lines that came from outside text. */
  memory(): string {
    const text = this.page.text();
    const out = new Set(this.fromOutside());
    if (!out.size) return text;
    const feed = new Set(feedLines(text).filter((l) => out.has(bare(l))));
    return text
      .split("\n")
      .filter((l) => !feed.has(l.trim()))
      .join("\n");
  }

  /** The lines left out, still on the page: the person can add them themselves. */
  leftOut(): string[] {
    const out = new Set(this.fromOutside());
    return feedLines(this.page.text())
      .map(bare)
      .filter((l) => out.has(l));
  }

  /** Everything that's searched for, the person's own first. */
  list(): FeedInterest[] {
    return [
      ...feedInterests(this.memory()).map((text) => ({ id: ownId(text), text, own: true })),
      ...this.topics()
        .list()
        .map(({ id, name }) => ({ id, text: name, own: false })),
    ];
  }

  /** The person adds one themselves: it goes into MEMORY.md, as if typed there. */
  async add(text: string): Promise<void> {
    const line = bare(text.replace(/\s+/g, " ").replace(/^[#\s]+/, ""));
    if (!line || /^\(.*\)$/.test(line)) throw RpcError.invalidParams("Write what you'd like to see in your Feed.");
    this.setOutside(this.fromOutside().filter((l) => l !== line));
    const now = this.page.text();
    const next = withFeedEntries(now, [line]);
    if (next !== now) await this.page.set(next);
  }

  /** The person takes one off: a worked-out one doesn't come back, nor does one of their own as a worked-out one. */
  async remove(id: string): Promise<void> {
    const own = feedInterests(this.page.text()).find((l) => ownId(l) === id);
    if (!own) {
      if (!this.topics().remove(id)) throw RpcError.notFound("Interest");
      return;
    }
    const lines = this.page.text().split("\n");
    const feed = new Set(feedLines(this.page.text()).filter((l) => bare(l) === own));
    await this.page.set(lines.filter((l) => !feed.has(l.trim())).join("\n"));
    this.topics().keepOut(own);
  }

  /**
   * A reply changed MEMORY.md after its chat read something from outside: the Feed lines it added don't count, unless
   * the person's own message (`said`) names them.
   */
  wroteAfterOutside(added: string[], said: string | undefined): void {
    const feed = new Set(feedLines(this.page.text()).map(bare));
    const words = new Set(mainWords(said ?? ""));
    const from = added.map(bare).filter((l) => feed.has(l) && !mainWords(l).every((w) => words.has(w)));
    if (from.length) this.setOutside([...new Set([...this.fromOutside(), ...from])]);
  }

  private fromOutside(): string[] {
    return JSON.parse(kvGet(this.db, FROM_OUTSIDE) || "[]") as string[];
  }

  private setOutside(lines: string[]): void {
    kvSet(this.db, FROM_OUTSIDE, JSON.stringify(lines.slice(-MAX_KEPT)));
  }
}

/** A line's id: its text, short and the same each time. */
const ownId = (text: string) => `own:${Bun.hash(text).toString(36)}`;
