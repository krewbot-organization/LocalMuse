// "What I look for" on top of the Feed (feed-design.md): what the person wrote in MEMORY.md's Feed section, then the
// topics KrewBot worked out (topics.ts). One list for the page, the chat and the daily news, so what's shown is what's
// searched for.
import { RpcError } from "../core/errors.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { type FeedEntry, feedEntries, withFeedEntries } from "../memory/feed-section.ts";
import type { MemoryPage } from "../memory/page.ts";
import type { FeedInterest } from "../protocol/models.ts";
import { type Topics, mainWords, sharesWord } from "./topics.ts";

/** Feed lines the assistant wrote after reading something from outside (kv, a JSON list): not searched for. */
const FROM_OUTSIDE = "feed.linesFromOutside";
/** When one of the owner's apps first asked for the list (kv): from then on they can see the topics. */
const SHOWN = "feed.interestsShown";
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
    const out = new Set(this.leftOutEntries(text).map((e) => e.line));
    if (!out.size) return text;
    return text
      .split("\n")
      .filter((_, i) => !out.has(i))
      .join("\n");
  }

  private leftOutEntries(text: string): FeedEntry[] {
    const out = new Set(this.topics().on() ? this.fromOutside() : []);
    return out.size ? feedEntries(text).filter((e) => out.has(e.bare)) : [];
  }

  /** The lines left out, still on the page: the person can add them themselves. */
  leftOut(): string[] {
    return this.leftOutEntries(this.page.text()).map((e) => e.text);
  }

  /** How many things the person's own lines look for. */
  count(): number {
    return feedEntries(this.memory()).filter((e) => e.interest).length;
  }

  /** Everything the news goes by, the person's own first. `own`: only those (a guest isn't told what was worked out). */
  list(own = false): FeedInterest[] {
    const lines = [...new Set(feedEntries(this.memory()).map((e) => e.text))].map((text) => ({ id: ownId(text), text, own: true }));
    if (own) return lines;
    return [
      ...lines,
      ...this.topics()
        .list()
        .map(({ id, name }) => ({ id, text: name, own: false })),
    ];
  }

  /** The list for one of the owner's apps. */
  show(): FeedInterest[] {
    if (!kvGet(this.db, SHOWN)) kvSet(this.db, SHOWN, new Date().toISOString());
    return this.list();
  }

  /** The topics the news may search for: none before the owner has an app that shows them. */
  searched(): string[] {
    return kvGet(this.db, SHOWN)
      ? this.topics()
          .list()
          .map((t) => t.name)
      : [];
  }

  /**
   * Whether a news post found with this search is the owner's only: it may be about a topic worked out from their chats.
   * Everyone's only when the search names a line written in the memory, and none of the topics.
   */
  ownerOnly(query: string | undefined): boolean {
    const topics = this.searched();
    if (!topics.length) return false;
    // A year both name says nothing.
    const q = (query ?? "").replace(/\p{N}{4}/gu, " ");
    const lines = feedEntries(this.memory()).filter((e) => e.interest);
    return topics.some((t) => sharesWord(t, q)) || !lines.some((e) => sharesWord(e.bare, q));
  }

  /** Others use this assistant too, and read its chats. */
  shared(): boolean {
    return this.topics().shared();
  }

  /** The person adds one themselves: it goes into MEMORY.md, as if typed there. */
  async add(text: string): Promise<void> {
    const line = bare(text.replace(/\s+/g, " ").replace(/^[#\s]+/, ""));
    if (!line || /^\(.*\)$/.test(line)) throw RpcError.invalidParams("Write what you'd like to see in your Feed.");
    this.setOutside(this.fromOutside().filter((l) => l !== line));
    await this.page.change((now) => withFeedEntries(now, [line]));
  }

  /** The person takes one off: a worked-out one doesn't come back, nor does one of their own as a worked-out one. */
  async remove(id: string): Promise<void> {
    if (!id.startsWith("own:")) {
      if (!this.topics().remove(id)) throw RpcError.notFound("Interest");
      return;
    }
    let gone: FeedEntry | undefined;
    await this.page.change((now) => {
      const own = feedEntries(now).filter((e) => ownId(e.text) === id);
      gone = own[0];
      const lines = new Set(own.map((e) => e.line));
      return now
        .split("\n")
        .filter((_, i) => !lines.has(i))
        .join("\n");
    });
    if (!gone) throw RpcError.notFound("Interest");
    if (gone.interest) this.topics().keepOut(gone.text);
  }

  /**
   * A reply changed MEMORY.md after its chat read something from outside: the Feed lines it added don't count, unless
   * the person's own message (`said`) names them.
   */
  wroteAfterOutside({ added, removed }: { added: string[]; removed: string[] }, said: string | undefined): void {
    const before = new Set(removed.map(bare));
    const entries = new Map(feedEntries(this.page.text()).map((e) => [e.bare, e]));
    const from = added.map(bare).filter((l) => entries.has(l) && !before.has(l) && !named(l, said));
    if (from.length) this.setOutside([...new Set([...this.fromOutside(), ...from])]);
  }

  /** The person edited the page: a line they took out and write again later is theirs. */
  edited(): void {
    const there = new Set(feedEntries(this.page.text()).map((e) => e.bare));
    const kept = this.fromOutside();
    if (kept.some((l) => !there.has(l))) this.setOutside(kept.filter((l) => there.has(l)));
  }

  /** Forgotten for good: no trace of it here. */
  forget(matches: (s: string) => boolean): void {
    this.topics().forget(matches);
    this.setOutside(this.fromOutside().filter((l) => !matches(l)));
  }

  private fromOutside(): string[] {
    return JSON.parse(kvGet(this.db, FROM_OUTSIDE) || "[]") as string[];
  }

  private setOutside(lines: string[]): void {
    kvSet(this.db, FROM_OUTSIDE, JSON.stringify(lines.slice(-MAX_KEPT)));
  }
}

/** The person's message names all of it. */
export function named(text: string, said: string | undefined): boolean {
  const words = new Set(mainWords(said ?? ""));
  return mainWords(text).every((w) => words.has(w));
}

/** A line's id: its text, short and the same each time. */
const ownId = (text: string) => `own:${Bun.hash(text).toString(36)}`;
