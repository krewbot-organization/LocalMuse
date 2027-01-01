// "What I look for" on top of the Feed (feed-design.md): what the person wrote in MEMORY.md's Feed section, then the
// topics KrewBot worked out (topics.ts). One list for the page, the chat and the daily news, so what's shown is what's
// searched for.
import { RpcError } from "../core/errors.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { type FeedEntry, feedEntries, withFeedEntries } from "../memory/feed-section.ts";
import type { MemoryPage } from "../memory/page.ts";
import type { FeedInterest } from "../protocol/models.ts";
import { type Topics, named, sharesWord } from "./topics.ts";

/** Feed lines the assistant wrote after reading something from outside (kv, a JSON list of Held): not searched for. */
const FROM_OUTSIDE = "feed.linesFromOutside";
/** When one of the owner's apps first asked for the list (kv): from then on they can see the topics. */
const SHOWN = "feed.interestsShown";
const MAX_KEPT = 200;

interface Held {
  line: string;
  /** What stood there before, which goes on counting. */
  was?: string;
}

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

  /** MEMORY.md for the daily news: as it is, but for the Feed lines that came from outside text (line for line). */
  memory(): string {
    return this.counted(this.page.text());
  }

  private counted(text: string): string {
    const held = new Map(this.held().map((h) => [h.line, h]));
    if (!held.size || !this.topics().on()) return text;
    const lines = text.split("\n");
    for (const e of feedEntries(text)) {
      const h = held.get(e.bare);
      if (h) lines[e.line] = h.was ? lines[e.line]!.replace(e.bare, () => h.was!) : "";
    }
    return lines.join("\n");
  }

  /** The lines left out, still on the page: the person can add them themselves. */
  leftOut(): string[] {
    const held = new Set(this.topics().on() ? this.held().map((h) => h.line) : []);
    return feedEntries(this.page.text())
      .filter((e) => held.has(e.bare))
      .map((e) => e.text);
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
    await this.page.change((now) => withFeedEntries(now, [line]));
    this.hold(this.held().filter((h) => h.line !== line));
  }

  /** The person takes one off: a worked-out one doesn't come back, nor does one of their own as a worked-out one. */
  async remove(id: string): Promise<void> {
    if (!id.startsWith("own:")) {
      if (!this.topics().remove(id)) throw RpcError.notFound("Interest");
      return;
    }
    let gone: FeedEntry | undefined;
    await this.page.change((now) => {
      const own = feedEntries(this.counted(now)).filter((e) => ownId(e.text) === id);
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
   * A reply changed MEMORY.md. `outside`: its chat had read something from outside; the Feed lines it added don't count
   * then, unless the person's own message (`said`) names them. One that didn't count doesn't either once it's reworded.
   */
  replied({ added, removed }: { added: string[]; removed: string[] }, outside: boolean, said: string | undefined): void {
    const before = removed.map(bare);
    const held = this.held();
    const there = new Set(feedEntries(this.page.text()).map((e) => e.bare));
    const more = [...new Set(added.map(bare))].flatMap((line): Held[] => {
      if (!there.has(line) || before.includes(line) || named(line, said)) return [];
      const from = before.filter((l) => follows(line, l));
      const was = from.find((l) => !held.some((h) => h.line === l)) ?? held.find((h) => from.includes(h.line))?.was;
      return outside || held.some((h) => from.includes(h.line)) ? [{ line, ...(was ? { was } : {}) }] : [];
    });
    if (more.length) this.hold([...held.filter((h) => !more.some((m) => m.line === h.line)), ...more]);
  }

  /**
   * The person edited the page, from `before`: a line they took out and write again later is theirs, and what they took
   * out isn't worked out again.
   */
  edited(before: string): void {
    const now = feedEntries(this.page.text());
    const there = new Set(now.map((e) => e.bare));
    const held = this.held();
    if (held.some((h) => !there.has(h.line))) this.hold(held.filter((h) => there.has(h.line)));
    for (const e of feedEntries(before))
      if (e.interest && !there.has(e.bare) && !held.some((h) => h.line === e.bare) && !now.some((n) => sharesWord(n.bare, e.bare)))
        this.topics().keepOut(e.text);
  }

  /** Forgotten for good: no trace of it here. */
  forget(matches: (s: string) => boolean): void {
    this.topics().forget(matches);
    this.hold(this.held().filter((h) => !matches(h.line) && !(h.was && matches(h.was))));
  }

  private held(): Held[] {
    return JSON.parse(kvGet(this.db, FROM_OUTSIDE) || "[]") as Held[];
  }

  private hold(lines: Held[]): void {
    kvSet(this.db, FROM_OUTSIDE, JSON.stringify(lines.slice(-MAX_KEPT)));
  }
}

/** What a line is about, for finding the one it took the place of: "skip" of "Skip: crypto", else its words. */
const label = (line: string) => /^(tone|style|skip|avoid|language)\b/i.exec(line)?.[1]?.toLowerCase();
const follows = (now: string, before: string) => (label(now) || label(before) ? label(now) === label(before) : sharesWord(now, before));

/** A line's id: its text, short and the same each time. */
const ownId = (text: string) => `own:${Bun.hash(text).toString(36)}`;
