// Promises in the person's texts (Messages on their Mac). At each check-in the server asks the Mac for what's new; the Mac looks
// itself and sends only texts that name a day or time, or are in a chat with an open promise, with two around each (TextsSince.swift).
// Codes, businesses and strangers stay there. What a model may read of them goes in one run without tools (read.ts).
// The owner's only, and not read at all while others use the assistant.
import { namesTime, TIME_WORDS } from "../checkin/time-words.ts";
import { logger } from "../core/log.ts";
import { onlyThanks } from "../core/said.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { MacBridge } from "../mac/mac-bridge.ts";
import { withOffset } from "../schedules/recurrence.ts";
import { linksIn, PromiseReader, type ReaderDeps, type ReadHit } from "./read.ts";
import type { Promises } from "./promises.ts";

const log = logger("promises");

export const TEXTS_TOOL = "mac_messages_since";
const STATE = "promises.texts";
const MAX_AGE_MS = 7 * 86_400_000;
const MAX_HITS = 30;
const MAX_RUNS_PER_DAY = 8;
const MAX_FAILED = 3;
/** Calls in one look, when the Mac has more but nothing of it is for a model. */
const MAX_CALLS = 3;
const MAX_SEEN = 500;
const CALL_MS = 30_000;

interface State {
  /** Up to where the texts were looked at: the Mac's own, kept as it is. None: start from now. */
  cursor?: string;
  /** When that was, for another Mac or a reset one. */
  since?: number;
  /** The person's day and its runs. */
  day?: string;
  runs?: number;
  /** Runs in a row that failed on the same texts. */
  failed?: number;
  /** The Mac wasn't there at the last check-in: it's asked once when it comes back. */
  missed?: boolean;
  /** Texts a model has read (guid): after a change of Mac they come again. */
  seen?: string[];
}

interface TextMessage {
  guid: string;
  at: string;
  fromMe: boolean;
  name?: string;
  from?: string;
  text: string;
  hit: boolean;
  attachments?: Array<{ name: string }>;
}
interface Answer {
  cursor: string;
  more: boolean;
  hits: Array<{ chat: string; group: boolean; name?: string; written: boolean; messages: TextMessage[] }>;
}

export interface TextsDeps extends ReaderDeps {
  db: Db;
  mac: Pick<MacBridge, "has" | "call">;
  /** The setting (promises.texts) is on and nobody else uses the assistant: otherwise what was noted from texts goes. */
  wanted(): boolean;
  /** The model that reads them may have them. */
  mayRead(): boolean;
  ownName(): string | undefined;
  promises: ReaderDeps["promises"] & Pick<Promises, "forget">;
}

export class PromiseTexts {
  private readonly reader: PromiseReader;
  private running?: Promise<void>;

  constructor(private readonly d: TextsDeps) {
    this.reader = new PromiseReader(d, "text");
  }

  /** Never throws: the check-in goes on without it. */
  look(): Promise<void> {
    return (this.running ??= this.lookNow().finally(() => (this.running = undefined)));
  }

  /** The Mac is back: what the last check-in couldn't ask. */
  async arrived(): Promise<void> {
    if (this.state().missed && this.d.mac.has(TEXTS_TOOL)) await this.look();
  }

  private async lookNow(): Promise<void> {
    try {
      if (!this.d.enabled()) return this.clear();
      if (!this.d.mayRead()) return;
      const s = this.state();
      if (!this.d.mac.has(TEXTS_TOOL)) return this.save({ ...s, missed: true });
      if (s.missed) this.save({ ...s, missed: false });
      for (let call = 0; call < MAX_CALLS; call++) if (!(await this.next())) return;
    } catch (err) {
      // Never its text: it may have some of a message in it.
      log.warn("couldn't look for promises in texts", { error: err instanceof Error ? err.name : "failed" });
    }
  }

  /** Nothing waits, and turned on again it starts from then. What was noted goes when it's off or there are guests. */
  clear(): void {
    if (!this.d.wanted()) this.d.promises.forget("text");
    this.d.db.query("DELETE FROM kv WHERE key = ?").run(STATE);
  }

  /** One answer of the Mac's. True: there's more, and no model was needed for this. */
  private async next(): Promise<boolean> {
    const s = this.state();
    const now = this.d.now();
    const today = withOffset(now, this.d.timeZone()).slice(0, 10);
    const runs = s.day === today ? (s.runs ?? 0) : 0;
    if (runs >= MAX_RUNS_PER_DAY) return false;
    const result = await this.d.mac.call(
      TEXTS_TOOL,
      {
        ...(s.cursor ? { cursor: s.cursor } : {}),
        ...(s.since ? { since: new Date(s.since).toISOString() } : {}),
        notBefore: new Date(now - MAX_AGE_MS).toISOString(),
        words: [TIME_WORDS],
        chats: [...new Set(this.texts().map((p) => p.address))],
        limit: MAX_HITS,
      },
      false,
      CALL_MS,
    );
    const answer = result.isError ? undefined : parse(result.text);
    if (!answer) {
      log.info("no answer from the Mac about new texts");
      return false;
    }
    // Turned off, a guest, or another model meanwhile.
    if (!this.d.enabled() || !this.d.mayRead()) return false;
    const looked: State = { ...s, cursor: answer.cursor, since: now, day: today, runs, failed: 0 };
    const hits = s.cursor ? this.take(answer, new Set(s.seen)) : [];
    if (!hits.length) {
      this.save(looked);
      return answer.more;
    }
    // Counted before it runs: a stop in between doesn't make it free.
    this.save({ ...s, day: today, runs: runs + 1 });
    const read = await this.reader.read(hits);
    if (!this.d.enabled()) return (this.clear(), false);
    const failed = (s.failed ?? 0) + 1;
    // The same texts come again after a run that failed, but not for ever.
    if (!read && failed < MAX_FAILED) this.save({ ...s, day: today, runs: runs + 1, failed });
    else this.save({ ...looked, runs: runs + 1, seen: [...(s.seen ?? []), ...hits.map((h) => h.key)].slice(-MAX_SEEN) });
    return false;
  }

  private texts() {
    return this.d.promises.open().filter((p) => p.from === "text");
  }

  private take(answer: Answer, seen: Set<string>): ReadHit[] {
    const open = this.texts();
    const hits: ReadHit[] = [];
    const oldest = this.d.now() - MAX_AGE_MS;
    const all = answer.hits
      .flatMap((c) => c.messages.filter((m) => m.hit).map((m) => ({ c, m, at: Date.parse(m.at) })))
      .sort((a, b) => a.at - b.at);
    for (const { c, m, at } of all) {
      if (!(at > oldest) || seen.has(m.guid) || hits.length >= MAX_HITS) continue;
      const by = m.fromMe ? "person" : "other";
      // Not a stranger's. In a group, "I'll bring it Friday" is for everybody: only one that names the person.
      if (!m.fromMe && (!c.written || (c.group && !this.namesPerson(m.text)))) continue;
      const files = (m.attachments ?? []).map((a) => a.name);
      if (!m.text.trim() && !files.length) continue;
      const mine = open.filter((p) => p.by === by && p.address === c.chat && p.writtenAt < at);
      const earlier = !onlyThanks(m.text) && hits.some((h) => h.by === by && h.address === c.chat);
      if (!namesTime(m.text) && !mine.length && !earlier) continue;
      const near = c.messages.filter((x) => x !== m);
      const ref = `text:${c.chat}`;
      hits.push({
        key: m.guid,
        by,
        who: plainName((c.group ? c.name : m.fromMe ? c.name : (m.name ?? c.name)) ?? (c.group ? "a group" : c.chat.split(";").at(-1)!)),
        address: c.chat,
        words: m.text,
        files,
        link: linksIn(m.text).some((l) => !near.some((x) => x.fromMe === m.fromMe && x.text.includes(l))),
        at,
        ref,
        isFrom: (r) => r === ref,
        open: mine,
        near: near.map((x) => `${x.fromMe ? "the user" : plainName(x.name ?? "the other")}: ${x.text}`),
      });
    }
    return hits;
  }

  private namesPerson(text: string): boolean {
    const first = this.d.ownName()?.trim().split(/\s+/)[0]?.toLowerCase();
    return (
      !!first &&
      !!text
        .toLowerCase()
        .match(/[\p{L}\p{M}]+/gu)
        ?.some((w) => w === first)
    );
  }

  private state(): State {
    return JSON.parse(kvGet(this.d.db, STATE) ?? "{}") as State;
  }

  private save(s: State): void {
    kvSet(this.d.db, STATE, JSON.stringify(s));
  }
}

/** A name from Contacts or a group's, which anybody in it can choose: short and plain. */
const plainName = (s: string) => {
  const name = s.replace(/["<>[\]`]/g, "").replace(/\s+/g, " ").trim().slice(0, 40); // prettier-ignore
  return name && !/https?:|www\./i.test(name) ? name : "someone";
};

function parse(text: string): Answer | undefined {
  try {
    const a = JSON.parse(text) as Partial<Answer> | null;
    if (!a || typeof a.cursor !== "string" || !a.cursor || !Array.isArray(a.hits)) return undefined;
    const ok = a.hits.every(
      (h) =>
        typeof h?.chat === "string" &&
        !/\s/.test(h.chat) &&
        Array.isArray(h.messages) &&
        h.messages.every((m) => typeof m?.guid === "string" && typeof m.text === "string" && typeof m.at === "string"),
    );
    return ok ? { cursor: a.cursor, more: a.more === true, hits: a.hits } : undefined;
  } catch {
    return undefined;
  }
}
