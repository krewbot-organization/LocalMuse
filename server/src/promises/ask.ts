// What others promised the person and didn't do, as far as their mail shows: asked about once, the morning after the day
// (design-choices/promises, D2 and D9). The sentence is the server's; of the promise it holds a name and a few plain words.
import { addDays } from "../memory/facts.ts";
import type { Question } from "../proactive/questions.ts";
import { localToInstant } from "../schedules/recurrence.ts";
import type { OpenPromise, Promises } from "./promises.ts";

/** Asked until this many days after the day; then it only stands in To-do. */
const LATEST_DAYS = 2;
const MAX_NAMED = 3;

export interface AskDeps {
  promises: Pick<Promises, "open" | "asked">;
  /** When everything the promise's mailbox had was last read, all of it. */
  readAt(box: string): number;
  /** A place it could have come to can't be read now. */
  unread(): boolean;
  today(): string;
  timeZone(): string;
}

export function promisesToAsk(d: AskDeps): Question[] {
  const today = d.today();
  const tz = d.timeZone();
  const after = (day: string) => localToInstant(`${addDays(day, 1)}T00:00`, tz);
  const late = d.promises.open().filter((p) => {
    if (p.by !== "other" || p.from !== "mail" || p.quiet || p.day >= today || addDays(p.day, LATEST_DAYS) < today) return false;
    return d.readAt(p.mailId.slice(0, p.mailId.indexOf(" "))) >= after(p.day);
  });
  if (!late.length || d.unread()) return [];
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
  return [
    {
      sources: late.map((p) => `promise:${p.id}`),
      also: late.map((p) => p.sourceRef),
      text,
      prepared: named
        .map(
          (p) =>
            `If they say yes: a reply to ${p.address}, threadId "${threadOf(p.sourceRef)}", asking in a friendly way about "${p.what}" (promise ${p.id}).`,
        )
        .join(" ")
        .concat(" It asks before it's sent. If they say it's done, mark the promise done; if no, leave it."),
      until: localToInstant(`${addDays(today, 1)}T00:00`, tz),
      asked: () => d.promises.asked(late.map((p) => p.id)),
    },
  ];
}

/** The thread as the mail tools know it: a mailbox's own, or the last part of a link into an app's. */
const threadOf = (ref: string) => (ref.startsWith("app:") ? ref.slice(ref.lastIndexOf("/") + 1) : ref.slice(ref.indexOf(":") + 1));
/** A name somebody chose themselves: with a number in it, the address is said instead. */
const who = (p: OpenPromise) => (/\d{4,}/.test(p.who.replace(/\s/g, "")) ? p.address : p.who);
const weekDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
