// Birthdays and anniversaries on the person's own calendars (Google Calendar, Apple Calendar), said ahead like a
// remembered date, only for people they have told the assistant about. Read by the server, never by the model; what was
// said or hushed is kept as a hash, no names.
import { createHash } from "node:crypto";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { addDays, type Fact, MENTION_DAYS, nextDay } from "./facts.ts";

/** One marked as a birthday or an anniversary by the calendar itself, not guessed from its title. */
export interface CalendarDate {
  kind: "birthday" | "anniversary";
  title: string;
  /** YYYY-MM-DD */
  day: string;
}

export interface CalendarComing {
  /** "Anna Miller's birthday" */
  text: string;
  day: string;
  /** The remembered dates that say the same: this one stands for them. */
  facts: string[];
  /** The same person as another calendar names them ("Anna's birthday"). */
  also: string[];
}

export interface CalendarBirthdaysDeps {
  db: Db;
  read(from: string, to: string): Promise<CalendarDate[]>;
  /** The owner's own active facts. */
  facts(): Fact[];
  hushFact(id: string): void;
  /** The first lines of the pages that are the owner's. */
  pages(): string[];
  ownName(): string | undefined;
  /** Titles of what's scheduled: a reminder the person already has. */
  scheduled(): string[];
}

interface Said {
  told?: string;
  quiet?: boolean;
}
/** `byFull`: said or hushed under a full name with this first name. */
type Kept = Said & { byFull?: Said };

const KEY = "dates.calendar";
/** Kept this many, the latest ones. */
const MAX_KEPT = 500;
const BIRTHDAY = [
  "birthday geburtstag anniversaire cumpleaños compleanno verjaardag aniversário fødselsdag födelsedag bursdag syntymäpäivä urodziny narozeniny",
  "день рождения doğum günü 誕生日 生日",
]
  .join(" ")
  .split(" ");
const ANNIVERSARY = ["anniversary", "wedding", "jahrestag", "hochzeitstag", "aniversario", "anniversario", "jubileum"];
const WORDS = new Set([...BIRTHDAY, ...ANNIVERSARY, "happy"]);
/** Small words that join a name to those ("Geburtstag von Anna", "Anna hat Geburtstag"): dropped at either end only. */
const JOINERS = new Set(["of", "for", "von", "hat", "van", "de", "del", "di", "da", "do", "du", "av", "-", "–", ":", "&"]);
/** Small words inside a name. */
const PARTICLES = new Set([
  "van",
  "der",
  "den",
  "de",
  "la",
  "del",
  "della",
  "di",
  "da",
  "dos",
  "du",
  "von",
  "zu",
  "ter",
  "bin",
  "al",
  "el",
  "y",
  "e",
]);
/** Between a couple's names. */
const AND = new Set(["and", "und", "et", "och", "og", "en"]);
/** Names that are months too: "in May" and "9 May" aren't a person. */
const MONTHS = new Set(["April", "May", "June", "August"]);

/** The name in such an event's title: "Anna Miller’s 40th Birthday" → "Anna Miller"; undefined when none is left. */
export function nameIn(title: string): string | undefined {
  const words = title
    .replaceAll("’", "'")
    .replace(/[()“”"🎂🎉]/gu, " ")
    .split(/\s+/)
    .map((w) =>
      w
        .replace(/'s$/i, "")
        .replace(/'$/, "")
        .replace(/^d'/i, "")
        .replace(/[,.!:]+$/, ""),
    )
    .filter((w) => w && !/^\d{1,3}(?:st|nd|rd|th|e|[ºª.])?$/i.test(w) && !WORDS.has(w.toLowerCase()));
  while (words.length && JOINERS.has(words[0]!.toLowerCase())) words.shift();
  while (words.length && JOINERS.has(words.at(-1)!.toLowerCase())) words.pop();
  const name = words.join(" ");
  // A name and nothing else: a title can hold any text, a link too. Names are capitalised, but for "van der" and such.
  if (words.some((w) => /^\p{Ll}/u.test(w) && !PARTICLES.has(w) && !AND.has(w))) return undefined;
  return /^\p{L}[\p{L}\p{M}'-]*\.?(?: (?:&|\p{L}[\p{L}\p{M}'-]*\.?)){0,5}$/u.test(name) && name.length <= 60 ? name : undefined;
}

/** "Anna's birthday is on 16 January": the birthday and its day, no place or time that would be lost. */
const ONLY_THE_DAY =
  /^[^:]{1,60}'s (?:\p{L}+ )?(?:birthday|anniversary)(?: (?:is|on|the|of|\d{1,4}(?:st|nd|rd|th)?,?|\p{Lu}\p{L}+,?)){0,8}\.?$/u;

/** Whether a remembered date is this kind of day, and not something else on it. */
const isKind = (text: string, kind: CalendarDate["kind"]) =>
  (kind === "birthday" ? [...BIRTHDAY, "born"] : ANNIVERSARY).some((w) => text.toLowerCase().includes(w));

const isTheDay = (f: Fact) => !!f.yearly || ONLY_THE_DAY.test(f.text.replaceAll("’", "'"));

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const names = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, "u").test(text);

/**
 * Whether what the person has said names this person: the full name; or the first name alone, unless they know that
 * first name with another surname.
 */
export function knows(all: string[], name: string): boolean {
  const month = name.split(" ")[0]!;
  const dates = new RegExp(
    `(?:(?<!\\p{L})(?:in|on|since|until|till|by|of|from|early|late|mid|next|last)|\\d(?:st|nd|rd|th)?\\.?)[ -]${month}(?!\\p{L})|(?<!\\p{L})${month} \\d`,
    "gu",
  );
  const texts = MONTHS.has(month) ? all.map((t) => t.replace(dates, " ")) : all;
  if (texts.some((t) => names(t, name))) return true;
  const [first, ...rest] = name.split(" ");
  if (!rest.length || first!.length < 2) return false;
  const surnamed = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(first!)}\\s+\\p{Lu}`, "u");
  return !texts.some((t) => surnamed.test(t)) && texts.some((t) => names(t, first!));
}

/** One name is the other's, or only its first name. */
function samePerson(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || x.split(" ")[0] === y || y.split(" ")[0] === x;
}

/**
 * The day it's told for. In a year without 29 February some calendars show such a birthday on 1 March, while a remembered
 * one is told for the 28th (nextDay): the 28th for both, so it's told once.
 */
function leapDay(e: CalendarDate, name: string, facts: Fact[]): string {
  const before = addDays(e.day, -1);
  if (!e.day.endsWith("-03-01") || !before.endsWith("-02-28")) return e.day;
  const leap = facts.some((f) => f.yearly && f.on_day?.endsWith("-02-29") && isKind(f.text, e.kind) && knows([f.text], name));
  return leap ? before : e.day;
}

export class CalendarBirthdays {
  constructor(private readonly d: CalendarBirthdaysDeps) {}

  /** Those from `today` to two weeks ahead, not yet said for that day and not hushed. */
  async comingUp(today: string): Promise<CalendarComing[]> {
    const last = addDays(today, MENTION_DAYS);
    const found = await this.d.read(today, addDays(last, 1));
    if (!found.length) return [];
    const facts = this.d.facts();
    const people = [
      ...this.d.pages(),
      ...facts.filter((f) => f.type === "relationship" || (f.on_day && isKind(f.text, "birthday"))).map((f) => f.text),
    ];
    const own = this.d.ownName()?.toLowerCase();
    // Known by the first name only: "Sam Lee" on Sam's own calendar is most likely Sam.
    const isOwn = (name: string) =>
      !!own && (name.toLowerCase() === own || (!own.includes(" ") && name.toLowerCase().split(" ")[0] === own));
    const kept = this.kept();
    const scheduled = this.d.scheduled().filter((s) => [...WORDS].some((w) => w !== "happy" && s.toLowerCase().includes(w)));
    const out: Array<CalendarComing & { name: string; kind: CalendarDate["kind"] }> = [];
    for (const shown of found) {
      const name = nameIn(shown.title);
      if (!name) continue;
      const e = { ...shown, day: leapDay(shown, name, facts) };
      if (e.day < today || e.day > last || isOwn(name) || !knows(people, name)) continue;
      const text = `${name}'s ${e.kind}`;
      // By this name; by the first name alone, as people say it; or, for a first name, by the full one.
      const rows = [kept[hash(text)], kept[hash(`${name.split(" ")[0]}'s ${e.kind}`)]];
      const full = name.includes(" ") ? undefined : rows[0]?.byFull;
      // Another day is another Anna.
      const fullQuiet = full?.quiet && (!full.told || full.told.slice(5) === e.day.slice(5));
      if (fullQuiet || full?.told === e.day || rows.some((r) => r?.quiet || r?.told === e.day) || knows(scheduled, name)) continue;
      const same = facts.filter(
        // A birthday dinner on the day has a place and a time to tell.
        (f) => f.on_day && isTheDay(f) && nextDay(f.on_day, !!f.yearly, today) === e.day && isKind(f.text, e.kind) && knows([f.text], name),
      );
      if (same.some((f) => f.quiet || f.told_for === e.day)) continue;
      // The same person in two calendars, in one maybe by first name only: once, by the fuller name.
      const twin = out.find((o) => o.day === e.day && o.kind === e.kind && samePerson(o.name, name));
      const merged = { name, kind: e.kind, text, day: e.day, facts: same.map((f) => f.id), also: [] as string[] };
      if (!twin) out.push(merged);
      else {
        const [keep, drop] = name.length > twin.name.length ? [merged, twin] : [twin, merged];
        out[out.indexOf(twin)] = {
          ...keep,
          facts: [...new Set([...keep.facts, ...drop.facts])],
          also: [...new Set([...keep.also, ...drop.also, drop.text])],
        };
      }
    }
    return out.map(({ text, day, facts, also }) => ({ text, day, facts, also }));
  }

  told(c: Pick<CalendarComing, "text" | "day" | "also">): void {
    for (const text of [c.text, ...c.also]) this.mark(text, { told: c.day });
  }

  /**
   * The person asked not to hear about it again; `text` is the line as it was said ("Anna's birthday."), maybe with its
   * day before it. Anything else about Anna isn't this.
   */
  hush(text: string): void {
    const said = /^(?:.*: )?([^:]+)'s (birthday|anniversary)\.?$/i.exec(text.replaceAll("’", "'").trim());
    const kind = said?.[2]!.toLowerCase() as CalendarDate["kind"] | undefined;
    const name = said && nameIn(said[1]!);
    if (!name || !kind) return;
    this.mark(`${name}'s ${kind}`, { quiet: true });
    // A remembered date for the same birthday would come up in its place.
    for (const f of this.d.facts()) if (f.on_day && isTheDay(f) && isKind(f.text, kind) && knows([f.text], name)) this.d.hushFact(f.id);
  }

  /** Under this name, and for another calendar that has the first name only. */
  private mark(text: string, change: Said) {
    this.keep(text, change);
    const [, first, kind] = /^(\S+) .*'s (\S+)$/.exec(text) ?? [];
    if (!first) return;
    const short = `${first}'s ${kind}`;
    this.keep(short, { byFull: { ...this.kept()[hash(short)]?.byFull, ...change } });
  }

  private kept(): Record<string, Kept> {
    return JSON.parse(kvGet(this.d.db, KEY) ?? "{}") as Record<string, Kept>;
  }

  private keep(text: string, change: Kept) {
    const { [hash(text)]: old, ...rest } = this.kept();
    const rows = [...Object.entries(rest), [hash(text), { ...old, ...change }] as const];
    // Over the limit the oldest go, those the person hushed last of all.
    const hushed = (r: Kept) => r.quiet || r.byFull?.quiet;
    const drop = new Set(
      [...rows.filter(([, r]) => !hushed(r)), ...rows.filter(([, r]) => hushed(r))]
        .slice(0, Math.max(0, rows.length - MAX_KEPT))
        .map(([k]) => k),
    );
    kvSet(this.d.db, KEY, JSON.stringify(Object.fromEntries(rows.filter(([k]) => !drop.has(k)))));
  }
}

function hash(text: string): string {
  const t = text.replaceAll("’", "'").trim().replace(/\.$/, "").toLowerCase();
  return createHash("sha256").update(t).digest("hex").slice(0, 24);
}
