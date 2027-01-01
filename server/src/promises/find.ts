// Finds promises in the person's mail, and sees when one was kept. At each check-in: what was sent and what came in since.
// A wrong promise is worse than a missed one, and mail is written by anybody, so a run of its own only reads (read.ts), and
// only mails get there that name a time or have to do with an open promise, with no more than the writer's own words
// (ownWords): the person's own from their Sent folder, others' only in a thread the person has written in to them.
// What's found is the owner's only (promises.ts).
import { ownWords } from "../checkin/answered.ts";
import { namesTime } from "../checkin/time-words.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { onlyThanks } from "../core/said.ts";
import { type MailBox, type NewMail, type ThreadMail, Unread, whyUnread } from "../mail/boxes.ts";
import { withOffset } from "../schedules/recurrence.ts";
import type { Promises } from "./promises.ts";
import { addressOf, isBetween, linksIn, nameOf, PromiseReader, type ReaderDeps, type ReadHit, type Said, shares } from "./read.ts";

const log = logger("promises");

const QUEUE = "promises.queue";
const RUNS = "promises.runs";
const MAX_QUEUE = 200;
/** A mail older than this isn't looked at any more: a promise in it is old news. */
const MAX_AGE_MS = 7 * 86_400_000;
const MAX_HITS = 30;
const MAX_RUNS_PER_DAY = 8;
const MAX_WORDS = 4000;
const MAX_TRIES = 3;
const MAX_RECIPIENTS = 5;
const BUDGET_MS = 60_000;
const LIST_MS = 15_000;

/** Mails that were read, so they aren't again. */
const SEEN = "promises.seen";
const MAX_SEEN = 500;

interface Queued extends NewMail {
  box: string;
  sent?: boolean;
  /** Times it couldn't be read, or its run failed. */
  tries?: number;
  /** Runs it was in that failed. */
  failed?: number;
}

/** One a model may read; whether it does, `look` decides. */
interface Mail extends Said {
  mail: Queued;
}
interface Hit extends ReadHit {
  mail: Queued;
}

export interface FinderDeps extends ReaderDeps {
  db: Db;
  /** The setting itself (promises.mail): off, what was noted from mail goes. */
  wanted(): boolean;
  promises: ReaderDeps["promises"] & Pick<Promises, "asking" | "forget" | "tidy">;
}

export class PromiseFinder {
  private readonly reader: PromiseReader;

  constructor(private readonly d: FinderDeps) {
    this.reader = new PromiseReader(d, "mail");
  }

  /** Never throws: the check-in goes on without it. */
  async look(boxes: MailBox[]): Promise<void> {
    try {
      if (!this.d.enabled()) return this.clear();
      this.d.promises.tidy();
      const asking = this.d.promises.asking();
      if (asking) log.info("still asking if done", { of: "promise", open: asking });
      const queue = await this.queue(boxes);
      const today = this.day(this.d.now());
      const [ranOn, ran] = (kvGet(this.d.db, RUNS) ?? "").split(" ");
      const runs = ranOn === today ? Number(ran) : 0;
      if (runs >= MAX_RUNS_PER_DAY) return;
      const end = Date.now() + BUDGET_MS;
      const done = new Set<Queued>();
      const mails: Mail[] = [];
      for (const mail of queue) {
        const box = boxes.find((b) => b.id === mail.box);
        if (!box) continue;
        const left = end - Date.now();
        if (mails.length >= MAX_HITS || left < 1000) break;
        try {
          const read = this.take(mail, await within(left, box.thread(mail.threadId, mail.id)), box);
          if (read) mails.push(read);
          else done.add(mail);
        } catch (err) {
          mail.tries = (mail.tries ?? 0) + 1;
          log.warn("couldn't read a mail", { error: whyUnread(err) });
        }
      }
      // The oldest first, across both folders: what was promised is there before the mail that keeps it.
      const open = this.d.promises.open();
      let hits: Hit[] = [];
      for (const m of mails.sort((a, b) => a.at - b.at)) {
        const hit = { ...m, open: open.filter((p) => p.by === m.by && p.writtenAt < m.at && isBetween(p, m)) };
        // What an earlier mail of these promises, it may keep.
        const earlier = !onlyThanks(m.words) && hits.some((h) => h.by === m.by && shares(h.address, m.address));
        if (namesTime(m.words) || hit.open.length || earlier) hits.push(hit);
        else done.add(m.mail);
      }
      hits = afterFailure(hits);
      if (hits.length) {
        kvSet(this.d.db, RUNS, `${today} ${runs + 1}`);
        const read = await this.reader.read(hits);
        for (const h of hits) {
          if (read) done.add(h.mail);
          else {
            h.mail.tries = (h.mail.tries ?? 0) + 1;
            h.mail.failed = (h.mail.failed ?? 0) + 1;
          }
        }
      }
      this.save(queue.filter((m) => !done.has(m) && (m.tries ?? 0) < MAX_TRIES));
      const seen = JSON.parse(kvGet(this.d.db, SEEN) ?? "[]") as string[];
      kvSet(this.d.db, SEEN, JSON.stringify([...seen, ...[...done].map(keyOf)].slice(-MAX_SEEN)));
    } catch (err) {
      log.warn("couldn't look for promises", { error: whyUnread(err) });
    }
  }

  /** Off: nothing waits, and turned on again it starts from then. What was noted goes only when the setting itself is off. */
  clear(): void {
    this.d.promises.tidy();
    if (!this.d.wanted()) this.d.promises.forget("mail");
    this.d.db.query("DELETE FROM kv WHERE key = ? OR key LIKE 'promises.cursor.%'").run(QUEUE);
  }

  private save(queue: Queued[]): void {
    kvSet(this.d.db, QUEUE, JSON.stringify(queue));
  }

  /** What's waiting, with what's new: what the person sent first, each the oldest first. */
  private async queue(boxes: MailBox[]): Promise<Queued[]> {
    const { db } = this.d;
    let queue = JSON.parse(kvGet(db, QUEUE) ?? "[]") as Queued[];
    const asked = await Promise.all(
      boxes.flatMap((box) =>
        (["sent", "inbox"] as const).map(async (folder) => {
          const key = `promises.cursor.${box.id}.${folder}`;
          try {
            return { key, folder, box: box.id, ...(await within(LIST_MS, box.since(folder, kvGet(db, key)))) };
          } catch (err) {
            log.warn("couldn't see what's new", { box: box.id, folder, error: whyUnread(err) });
            return undefined;
          }
        }),
      ),
    );
    // Gmail tells of the last hour again: what was read isn't read twice.
    const known = new Set([...queue.map(keyOf), ...(JSON.parse(kvGet(db, SEEN) ?? "[]") as string[])]);
    for (const r of asked)
      for (const { starts, ...m } of r?.messages ?? []) {
        const mail = { box: r!.box, ...m, ...(r!.folder === "sent" ? { sent: true } : {}) };
        // Others count only in a thread the person wrote in, so one that starts a thread (a newsletter) isn't read at all.
        if (!known.has(keyOf(mail)) && (mail.sent || !starts)) queue.push(mail);
      }
    queue = queue
      .filter((m) => m.at > this.d.now() - MAX_AGE_MS)
      .sort((a, b) => a.at - b.at)
      .slice(-MAX_QUEUE)
      .sort((a, b) => Number(b.sent ?? false) - Number(a.sent ?? false) || a.at - b.at);
    this.save(queue);
    for (const r of asked) if (r) kvSet(db, r.key, r.cursor);
    return queue;
  }

  /** What of a mail a model may read, if anything. */
  private take(mail: Queued, thread: ThreadMail[], box: MailBox): Mail | undefined {
    const own = thread.find((m) => m.id === mail.id);
    if (!own) throw new Unread("the mail isn't in its thread");
    const rest = thread.filter((m) => m !== own);
    const by = own.sent ? "person" : "other";
    const from = addressOf(own.from);
    const to = own.to.split(",").filter((t) => t.trim());
    if (own.sent ? !to.length || to.length > MAX_RECIPIENTS : false) return undefined;
    // Not a stranger, nor a newsletter: the person wrote to them in this thread, by the Sent folder, not by a name in From.
    if (!own.sent && !rest.some((m) => m.sent && m.at < own.at && m.to.split(",").map(addressOf).includes(from))) return undefined;
    const words = ownWords(
      own.body,
      rest.filter((m) => m.sent !== own.sent).map((m) => m.body),
      rest.filter((m) => m.sent === own.sent).map((m) => m.body),
    );
    if (!words || words.length > MAX_WORDS) return undefined;
    const address = own.sent ? to.map(addressOf).sort().join(" ") : from;
    return {
      mail,
      key: keyOf(mail),
      by,
      who: own.sent ? to.map(nameOf).join(", ").slice(0, 80) : nameOf(own.from),
      address,
      words,
      files: own.files,
      link: linksIn(words).some((l) => !rest.some((m) => m.sent === own.sent && m.body.includes(l))),
      at: own.at,
      ref: box.ref(mail.threadId),
      isFrom: (ref) => box.isFrom(ref, mail.threadId),
    };
  }

  private day(at: number): string {
    return withOffset(at, this.d.timeZone()).slice(0, 10);
  }
}

/**
 * After a run that failed, with half of the writers in it, then with one: a mail that spoils it takes few others with it, and
 * a model that was away for a while doesn't hold up everybody.
 */
function afterFailure(hits: Hit[]): Hit[] {
  const failed = Math.max(0, ...hits.map((h) => h.mail.failed ?? 0));
  if (!failed) return hits;
  const writer = (h: Hit) => `${h.by} ${h.address}`;
  const writers = [...new Set(hits.filter((h) => h.mail.failed === failed).map(writer))];
  const now = writers.slice(0, failed > 1 ? 1 : Math.ceil(writers.length / 2));
  return hits.filter((h) => now.includes(writer(h)));
}

const keyOf = (m: { box: string; id: string }) => `${m.box} ${m.id}`;

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Unread("took too long")), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
