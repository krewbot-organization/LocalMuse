// Promises in the person's texts (Messages on their Mac). At each check-in the server asks the Mac for what's new; the Mac looks
// itself and sends only texts that name a day or time, or are in a chat with an open promise, with two around each (TextsSince.swift).
// Codes, businesses and strangers stay there. What a model may read of them goes in one run without tools (read.ts).
// The owner's only, and not read at all while others use the assistant.
import { namesTime, TIME_WORDS } from "../checkin/time-words.ts";
import { logger } from "../core/log.ts";
import { mentions, onlyThanks } from "../core/said.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { MacBridge } from "../mac/mac-bridge.ts";
import { withOffset } from "../schedules/recurrence.ts";
import { linksIn, PromiseReader, type ReaderDeps, type ReadHit } from "./read.ts";
import type { OpenPromise, Promises } from "./promises.ts";

const log = logger("promises");

export const TEXTS_TOOL = "mac_messages_since";
const STATE = "promises.texts";
/** A promise's source: this and its chat, without the service ("iMessage;-;"): a person's texts come over more than one. */
const REF = "text:";
const MAX_AGE_MS = 7 * 86_400_000;
const MAX_HITS = 30;
const MAX_RUNS_PER_DAY = 8;
const MAX_FAILED = 3;
/** Calls in one look, when the Mac has more but nothing of it is for a model. */
const MAX_CALLS = 3;
const MAX_SEEN = 500;
/** What goes along before and after a text. */
const AROUND = 2;
const CALL_MS = 30_000;

interface State {
  /** Up to where the texts were looked at: the Mac's own, kept as it is. None: start from now. */
  cursor?: string;
  /** When that was, for another Mac or a reset one. */
  since?: number;
  /** The person's day and its runs. */
  day?: string;
  runs?: number;
  /** How often what went to the model was halved after runs that failed. */
  failed?: number;
  /** The one text in the run under way (guid). Still there at the next look: that run was cut off. */
  alone?: string;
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
  /** The assistant works on its own (checkIn.enabled). Off: no look from anywhere, and what was noted stays. */
  onItsOwn(): boolean;
  /** What mayRead() goes by is there. */
  prepare(): Promise<void>;
  /** The model that reads them may have them. */
  mayRead(): boolean;
  /** Asks the person whether it may, where that's still open; `needed` false: a question still there is over. */
  ask(needed: boolean): void;
  ownName(): string | undefined;
  promises: ReaderDeps["promises"] & Pick<Promises, "forget" | "asked">;
}

export class PromiseTexts {
  private readonly reader: PromiseReader;
  private running?: Promise<void>;
  /** Each clear() ends what was under way. */
  private cleared = 0;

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
      // The Mac coming back, a yes on the card or the switch for texts asks for a look outside a check-in.
      if (!this.d.onItsOwn()) return;
      await this.d.prepare();
      if (!this.d.enabled()) return this.clear();
      // Only where there are texts to read: the Mac is here and Messages is on.
      const may = this.d.mayRead();
      if (may || this.d.mac.has(TEXTS_TOOL)) this.d.ask(!may);
      if (!may) return;
      const s = this.state();
      if (!this.d.mac.has(TEXTS_TOOL)) return this.save({ ...s, missed: true });
      if (s.missed) this.save({ ...s, missed: false });
      for (let call = 0; call < MAX_CALLS; call++) if (!(await this.next())) return;
    } catch (err) {
      // Never its text: it may have some of a message in it.
      log.warn("couldn't look for promises in texts", { error: err instanceof Error ? err.name : "failed" });
    }
  }

  /** When a look last saw all there was; undefined: not since it was turned on. */
  lookedAt(): number | undefined {
    return this.state().since;
  }

  /** Nothing waits, and turned on again it starts from then; the day's runs still count. What was noted goes when it's off or there are guests. */
  clear(): void {
    this.cleared++;
    this.d.ask(false);
    if (!this.d.wanted()) this.d.promises.forget("text");
    const { day, runs, seen } = this.state();
    this.save({ day, runs, seen });
  }

  /** One answer of the Mac's. True: there's more, and no model was needed for this. */
  private async next(): Promise<boolean> {
    const s = this.state();
    const { cleared } = this;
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
        chats: [...new Set(this.texts().map((p) => p.sourceRef.slice(REF.length)))],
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
    if (cleared !== this.cleared || !this.d.enabled() || !this.d.mayRead()) return false;
    // `since`: the last look that saw everything.
    const looked: State = {
      ...s,
      cursor: answer.cursor,
      since: answer.more ? s.since : now,
      day: today,
      runs,
      failed: 0,
      alone: undefined,
    };
    const hits = s.cursor ? this.take(answer, new Set(s.seen)) : [];
    if (!hits.length) {
      this.save(looked);
      return answer.more;
    }
    // After a run that failed, half of them, then half of those: the one that spoils it is found and passed over, alone.
    const failed = s.failed ?? 0;
    if (s.alone && failed >= MAX_FAILED) {
      // Its last run was cut off.
      this.save({ ...s, failed: 0, alone: undefined, seen: later(s.seen, [s.alone]) });
      return true;
    }
    const batch = hits.slice(0, Math.ceil(Math.min(hits.length, MAX_HITS) / 2 ** failed));
    const alone = batch.length === 1 ? batch[0]!.key : undefined;
    // Counted before it runs, as one that failed: a stop in between doesn't make it free.
    const ran: State = { ...s, day: today, runs: runs + 1, failed: failed + 1, alone };
    this.save(ran);
    const read = await this.reader.read(batch, () => cleared === this.cleared && this.d.enabled());
    if (cleared !== this.cleared) return false;
    if (!this.d.enabled()) return (this.clear(), false);
    const passed = !read && !!alone && failed + 1 >= MAX_FAILED;
    if (!read && !passed) return (this.save({ ...ran, alone: undefined }), false);
    const seen = later(
      s.seen,
      batch.map((h) => h.key),
    );
    // The cursor moves once all of them were read; until then the Mac gives them again. Each half that worked lets the next
    // be bigger: after a model that was away for a while nothing is wrong with them.
    if (batch.length < hits.length) this.save({ ...ran, failed: passed ? 0 : Math.max(0, failed - 1), alone: undefined, seen });
    else this.save({ ...looked, runs: runs + 1, seen });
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
      if (!(at > oldest) || seen.has(m.guid)) continue;
      const by = m.fromMe ? "person" : "other";
      // Not a stranger's. In a group, "I'll bring it Friday" is for everybody: only one that names the person.
      if (!m.fromMe && (!c.written || (c.group && !this.namesPerson(m.text)))) continue;
      const chat = c.chat.split(";").at(-1)!;
      // In a group each one is somebody of their own, or another's text could settle a promise.
      const sender = c.group && !m.fromMe ? m.from?.replace(/\s/g, "") : "";
      if (sender === undefined) continue;
      const address = REF + chat + (sender && `#${sender}`);
      const files = (m.attachments ?? []).map((a) => a.name);
      this.spokenOf(m, at, files, REF + chat, address, open);
      if (!m.text.trim() && !files.length) continue;
      const mine = open.filter((p) => p.by === by && p.address === address && p.writtenAt < at);
      const earlier = !onlyThanks(m.text) && hits.some((h) => h.by === by && h.address === address);
      if (!namesTime(m.text) && !mine.length && !earlier) continue;
      const others = c.messages.filter((x) => x !== m);
      const place = c.messages.indexOf(m);
      const near = c.messages.slice(Math.max(0, place - AROUND), place + AROUND + 1).filter((x) => x !== m);
      const ref = REF + chat;
      hits.push({
        key: m.guid,
        by,
        who: plainName(
          (c.group && !m.fromMe ? (m.name ?? m.from) : m.fromMe ? c.name : (m.name ?? c.name)) ?? (c.group ? "a group" : chat),
        ),
        address,
        group: c.group,
        words: m.text,
        files,
        link: linksIn(m.text).some((l) => !others.some((x) => x.fromMe === m.fromMe && x.text.includes(l))),
        at,
        ref,
        isFrom: (r) => r === ref,
        open: mine,
        near: near.map((x) => `${x.fromMe ? "the user" : plainName(x.name ?? "the other")}: ${x.text}`),
      });
    }
    return hits;
  }

  /**
   * They're on about what somebody promised there, or a file or link came, from
   * its day on: no question whether the person should ask. Before that day it may be about anything: what the reader says counts.
   */
  private spokenOf(m: TextMessage, at: number, files: string[], chat: string, address: string, open: OpenPromise[]): void {
    const day = withOffset(at, this.d.timeZone()).slice(0, 10);
    const about = open.filter(
      (p) =>
        p.by === "other" &&
        p.writtenAt < at &&
        day >= p.day &&
        (m.fromMe ? p.sourceRef === chat : p.address === address) &&
        (mentions([m.text, ...files].join("\n"), p.what) || (!m.fromMe && (files.length > 0 || linksIn(m.text).length > 0))),
    );
    this.d.promises.asked(about.map((p) => p.id));
  }

  /** Written as a name: "will" isn't Will. */
  private namesPerson(text: string): boolean {
    const plain = (x: string) => x.normalize("NFC").replace(/’/g, "'");
    const first = plain(this.d.ownName() ?? "").trim().split(/\s+/)[0]!.replace(/[^\p{L}\p{M}'-]/gu, ""); // prettier-ignore
    const name = first.charAt(0).toUpperCase() + first.slice(1);
    return !!name && new RegExp(`(?<![\\p{L}\\p{M}-])${name}(?![\\p{L}\\p{M}-])`, "u").test(plain(text));
  }

  private state(): State {
    return JSON.parse(kvGet(this.d.db, STATE) ?? "{}") as State;
  }

  private save(s: State): void {
    kvSet(this.d.db, STATE, JSON.stringify(s));
  }
}

const later = (seen: string[] = [], keys: string[]) => [...seen, ...keys].slice(-MAX_SEEN);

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
