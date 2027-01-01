// What others promised the person and didn't do, as far as their mail shows: asked about once, the morning after the day
// (design-choices/promises, D2 and D9). The sentence is the server's; of the promise it holds a name and a few plain words.
import { logger } from "../core/log.ts";
import { whyUnread } from "../mail/boxes.ts";
import { addDays } from "../memory/facts.ts";
import type { Question } from "../proactive/questions.ts";
import { localToInstant } from "../schedules/recurrence.ts";
import type { OpenPromise, Promises } from "./promises.ts";

const log = logger("promises");

/** Asked until this many days after the day; then it only stands in To-do. */
const LATEST_DAYS = 2;
const MAX_NAMED = 3;
/** Looked up for one message; the rest waits for the next. */
const MAX_CHECKED = 6;
const CHECK_MS = 60_000;

export interface AskDeps {
  promises: Pick<Promises, "open" | "asked">;
  /** Whether the person was asked about this already (promise:<id>), or got a message about it (a mail's reference). */
  raised(source: string): boolean;
  /** Whether anything about it has come since (arrived.ts). Throws when that can't be told. */
  arrived(p: OpenPromise): Promise<boolean>;
  today(): string;
  timeZone(): string;
}

export function promisesToAsk(d: AskDeps): Question[] {
  const late = lateOnes(d).slice(0, MAX_CHECKED);
  return late.length ? [{ ...question(d, late), check: () => check(d, late) }] : [];
}

function lateOnes(d: AskDeps): OpenPromise[] {
  const today = d.today();
  return d.promises
    .open()
    .filter(
      (p) => p.by === "other" && p.from === "mail" && !p.quiet && !p.maybeDone && p.day < today && addDays(p.day, LATEST_DAYS) >= today,
    )
    .filter((p) => !d.raised(`promise:${p.id}`) && !d.raised(p.sourceRef));
}

/** Only those nothing has come about. One that can't be told waits. */
async function check(d: AskDeps, late: OpenPromise[]): Promise<Question | undefined> {
  const end = Date.now() + CHECK_MS;
  const missing: OpenPromise[] = [];
  const counts = { missing: 0, came: 0, unclear: 0 };
  for (const p of late) {
    try {
      if (await within(end - Date.now(), d.arrived(p))) {
        d.promises.asked([p.id]);
        counts.came++;
      } else missing.push(p);
    } catch (err) {
      counts.unclear++;
      log.info("couldn't tell whether it came", { why: whyUnread(err) });
    }
  }
  counts.missing = missing.length;
  log.info("looked whether promises were kept", counts);
  // Closed or moved meanwhile.
  const now = new Map(lateOnes(d).map((p) => [p.id, p]));
  const still = missing.filter((p) => now.get(p.id)?.day === p.day);
  return still.length ? question(d, still) : undefined;
}

function question(d: AskDeps, late: OpenPromise[]): Question {
  const named = late.slice(0, MAX_NAMED);
  const more = late.length - named.length;
  const text =
    late.length === 1
      ? `${who(named[0]!)} said you'd have this by ${weekDay(named[0]!.day)}: “${named[0]!.what}”. I haven't seen it yet. Should I ask?`
      : [
          "I haven't seen these yet:",
          ...named.map((p) => `- ${who(p)}, by ${weekDay(p.day)}: “${p.what}”`),
          ...(more ? [`- and ${more} more, in To-do under Promises`] : []),
          "",
          "Should I ask them? You can also tell me which.",
        ].join("\n");
  return {
    sources: late.map((p) => `promise:${p.id}`),
    also: late.map((p) => p.sourceRef),
    text,
    prepared: named
      .map(
        (p) =>
          `If they say yes: a reply to ${p.address}${threadOf(p.sourceRef)}, asking in a friendly way about "${p.what}" (promise ${p.id}).`,
      )
      .join(" ")
      .concat(" It asks before it's sent. If they say it's done, mark the promise done; if no, leave it."),
    until: localToInstant(`${addDays(d.today(), 1)}T00:00`, d.timeZone()),
    asked: () =>
      d.promises.asked(
        late.map((p) => p.id),
        true,
      ),
  };
}

/** The thread as the mail tools know it: a mailbox's own, or the last part of a link into an app's. Its id is the sender's choice. */
function threadOf(ref: string): string {
  const id = ref.startsWith("app:") ? ref.slice(ref.lastIndexOf("/") + 1) : ref.slice(ref.indexOf(":") + 1);
  return /^[^\s"]{1,200}$/.test(id) ? `, threadId "${id}"` : "";
}
/** A name somebody chose themselves: with a number in it, the address is said instead. */
const who = (p: OpenPromise) => (/\d{4,}/.test(p.who.replace(/\s/g, "")) ? p.address : p.who).slice(0, 40);
const weekDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("took too long")), Math.max(0, ms))));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
