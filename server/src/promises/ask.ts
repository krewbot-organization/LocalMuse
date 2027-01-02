// What the chat says about promises, each once for a day agreed (design-choices/promises, D2, D9, D18). The person's own on the morning of their day;
// what others promised and nobody has seen, the morning after. The sentences are the server's; of a promise they hold a name and a
// few plain words.
import { logger } from "../core/log.ts";
import { whyUnread } from "../mail/boxes.ts";
import { addDays } from "../memory/facts.ts";
import type { Question } from "../proactive/questions.ts";
import { localToInstant } from "../schedules/recurrence.ts";
import type { OpenPromise, Promises } from "./promises.ts";

const log = logger("promises");

/** Said until this many days after the day. */
const LATEST_DAYS = 2;
const MAX_NAMED = 3;
/** Looked up for one message; the rest waits for the next. */
const MAX_CHECKED = 6;
const CHECK_MS = 60_000;

export interface AskDeps {
  promises: Pick<Promises, "open" | "asked">;
  /** Whether the person was asked about this already (promise:<id>:<day>), or got a message about it (a mail's reference). */
  raised(source: string): boolean;
  /** Whether anything about it has come since (arrived.ts). Throws when that can't be told. */
  arrived(p: OpenPromise): Promise<boolean>;
  today(): string;
  /** The person's day a moment is on. */
  dayOf(at: number): string;
  timeZone(): string;
}

export function promisesToAsk(d: AskDeps): Question[] {
  const due = dueOnes(d);
  const late = lateOnes(d).slice(0, MAX_CHECKED);
  return [...(due.length ? [ownQuestion(d, due)] : []), ...(late.length ? [{ ...question(d, late), check: () => check(d, late) }] : [])];
}

/** Put off, it is a new agreement: said again on its new day. */
const sourceOf = (p: OpenPromise) => `promise:${p.id}:${p.day}`;

const unsaid = (d: AskDeps, from: string, to: string) =>
  d.promises.open().filter((p) => !p.quiet && p.day >= from && p.day <= to && !d.raised(sourceOf(p)));

/** The person's own, from their day on. Made and due on one day, a reminder would come right after it. */
const dueOnes = (d: AskDeps) =>
  unsaid(d, addDays(d.today(), -LATEST_DAYS), d.today()).filter((p) => p.by === "person" && d.dayOf(p.writtenAt) !== p.day);

const lateOnes = (d: AskDeps) =>
  unsaid(d, addDays(d.today(), -LATEST_DAYS), addDays(d.today(), -1)).filter(
    (p) => p.by === "other" && !p.maybeDone && !d.raised(p.sourceRef),
  );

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

/** It doesn't say that nothing was seen: whether the person did it, KrewBot often can't know (a call, a parcel). */
function ownQuestion(d: AskDeps, due: OpenPromise[]): Question {
  const by = (p: OpenPromise) => (p.day === d.today() ? "today" : weekDay(p.day));
  const [first] = due;
  const sameDay = due.every((p) => p.day === first!.day);
  return {
    ...about(d, due),
    text:
      due.length === 1
        ? `You told ${who(first!)} you'd do this by ${by(first!)}: “${first!.what}”. Should I help with it, or is it done?`
        : [
            sameDay ? `You said you'd do these by ${by(first!)}:` : "You said you'd do these:",
            ...listed(due, (p) => `${who(p)}${sameDay ? "" : `, by ${by(p)}`}`),
            "",
            "Should I help with any of them? You can also tell me what's done.",
          ].join("\n"),
    prepared: `The user's own promises: ${named(due)
      .map((p) => `"${p.what}" for ${who(p)}, with ${reach(p)} (promise ${p.id})`)
      .join(
        "; ",
      )}. If they say one is done, mark it done; if they want help, do what you can of it. Sending asks first. A bare yes may mean either: ask which, and don't mark it done. If no, leave it.`,
  };
}

function question(d: AskDeps, late: OpenPromise[]): Question {
  const [first] = late;
  return {
    ...about(d, late),
    text:
      late.length === 1
        ? `${who(first!)} said you'd have this by ${weekDay(first!.day)}: “${first!.what}”. I haven't seen it yet. Should I ask?`
        : [
            "I haven't seen these yet:",
            ...listed(late, (p) => `${who(p)}, by ${weekDay(p.day)}`),
            "",
            "Should I ask them? You can also tell me which.",
          ].join("\n"),
    prepared: named(late)
      .map((p) => `If they say yes: ${reach(p)}, asking in a friendly way about "${p.what}" (promise ${p.id}).`)
      .join(" ")
      .concat(" It asks before it's sent. If they say it's done, mark the promise done; if no, leave it."),
  };
}

const named = (all: OpenPromise[]) => all.slice(0, MAX_NAMED);
const listed = (all: OpenPromise[], head: (p: OpenPromise) => string) => [
  ...named(all).map((p) => `- ${head(p)}: “${p.what}”`),
  ...(all.length > MAX_NAMED ? [`- and ${all.length - MAX_NAMED} more. Ask me for the rest.`] : []),
];

const about = (d: AskDeps, all: OpenPromise[]) => ({
  sources: all.map(sourceOf),
  also: all.map((p) => p.sourceRef),
  until: localToInstant(`${addDays(d.today(), 1)}T00:00`, d.timeZone()),
  asked: () =>
    d.promises.asked(
      all.map((p) => p.id),
      true,
    ),
});

/** How to write to them, for the agent. */
function reach(p: OpenPromise): string {
  if (p.from === "mail") return `a reply to ${p.address}${threadOf(p.sourceRef)}`;
  const chat = p.sourceRef.slice("text:".length);
  if (p.from === "text" && /^[^\s"]{1,200}$/.test(chat)) return `a text in the Messages chat with "${chat}" in its id`;
  return `a message to "${who(p)}"`;
}

/** The thread as the mail tools know it: a mailbox's own, or the last part of a link into an app's. Its id is the sender's choice. */
function threadOf(ref: string): string {
  const id = ref.startsWith("app:") ? ref.slice(ref.lastIndexOf("/") + 1) : ref.slice(ref.indexOf(":") + 1);
  return /^[^\s"]{1,200}$/.test(id) ? `, threadId "${id}"` : "";
}
/** A mail's writer chose their name themselves: with a number in it, the address is said instead. */
const who = (p: OpenPromise) => (p.from === "mail" && /\d{4,}/.test(p.who.replace(/\s/g, "")) ? p.address : p.who).slice(0, 40);
const weekDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("took too long")), Math.max(0, ms))));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
