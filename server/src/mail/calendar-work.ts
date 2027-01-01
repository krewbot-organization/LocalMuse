// Reading a calendar's events with ical.js: in turns with other work, each time zone worked out once.
import ICAL from "ical.js";
import { logger } from "../core/log.ts";
import { AccountApiError } from "./types.ts";

const log = logger("calendar");

// Work is counted in steps, so that a slow machine reads the same events as a fast one.
/** One event. */
const EVENT = { steps: 500_000, ms: 5000 };
/** One event the first time round: the short ones come first. */
const FIRST = { steps: 30_000, ms: 5000 };
/** One read, all events together. */
const READ = { steps: 25_000_000, ms: 60_000 };
/** Other work gets its turn this often during a read. */
const TURN_MS = 25;
const MAX_LENGTH = 25_000_000;
const MAX_SEARCHED = 2_000_000_000;
const MAX_KEY = 20_000;
const MAX_RULE = 4000;

export class TooMuchWork extends Error {}

/** The work being counted now. */
let left: { steps: number; until: number } | undefined;
function step(): void {
  if (left && (--left.steps < 0 || performance.now() > left.until)) throw new TooMuchWork("too much work");
}

function counted(owner: object, name: string): void {
  const methods = owner as Record<string, (...args: unknown[]) => unknown>;
  const original = methods[name];
  if (!original) throw new Error(`ical.js has no ${name}`);
  methods[name] = function (this: unknown, ...args: unknown[]) {
    step();
    return original.apply(this, args);
  };
}
interface Zone {
  component: ICAL.Component;
  changes: unknown[];
  expandedUntilYear: number;
}
const { RecurIterator, Time, Timezone } = ICAL as unknown as {
  RecurIterator: { prototype: object };
  Time: object;
  Timezone: { prototype: { _ensureCoverage(this: Zone, year: number): void } };
};
for (const name of ["check_contracting_rules", "increment_month", "expand_year_days"]) counted(RecurIterator.prototype, name);
counted(Time, "daysInMonth");

// Most events bring the same few time zones.
const zones = new Map<string, { changes: unknown[]; until: number }>();
const MAX_ZONES = 50;
const MAX_CHANGES = 2000;
const expand = Timezone.prototype._ensureCoverage;
Timezone.prototype._ensureCoverage = function (this: Zone, year: number): void {
  if (this.changes.length && this.expandedUntilYear >= year) return;
  const key = JSON.stringify(this.component.jCal);
  const known = zones.get(key);
  if (known && known.until >= year) {
    this.changes = known.changes;
    this.expandedUntilYear = known.until;
    return;
  }
  this.changes = [];
  expand.call(this, year);
  if (!this.changes.length || this.changes.length > MAX_CHANGES || key.length > MAX_KEY) return;
  if (zones.size >= MAX_ZONES) zones.delete(zones.keys().next().value!);
  zones.set(key, { changes: this.changes, until: this.expandedUntilYear });
};

/** How long a line's parameters are. */
function searchedIn(line: string): number {
  let sum = 0;
  let colon = -1;
  const mark = /;[^;=]*=|"/g;
  while (mark.exec(line)) {
    if (colon < mark.lastIndex && colon !== line.length) {
      colon = line.indexOf(":", mark.lastIndex);
      if (colon < 0) colon = line.length;
    }
    sum += colon - mark.lastIndex;
  }
  return sum;
}

/** An event's text as ical.js reads it. */
export function parseEvent(data: string): ICAL.Component {
  if (data.length > MAX_LENGTH) throw new Error("too large");
  const text = data.replace(/\r?\n[ \t]/g, "");
  let searched = 0;
  for (let at = 0; at < text.length;) {
    const end = text.indexOf("\n", at);
    const line = text.slice(at, end < 0 ? text.length : end);
    at += line.length + 1;
    if (line.length > MAX_RULE && /^(?:RRULE|EXRULE)\b/i.test(line)) throw new Error("too large");
    if (/^[^:;]*;/.test(line)) searched += searchedIn(line);
    if (searched > MAX_SEARCHED) throw new Error("too large");
  }
  return new ICAL.Component(ICAL.parse(data));
}

function within<T>(limit: { steps: number; ms: number }, fn: () => T): { value?: T; err?: unknown; steps: number } {
  const before = left;
  const mine = { steps: limit.steps, until: performance.now() + limit.ms };
  left = mine;
  try {
    return { value: fn(), steps: limit.steps - mine.steps };
  } catch (err) {
    return { err, steps: limit.steps - mine.steps };
  } finally {
    left = before;
  }
}

/** Work on one event. */
export function oneEvent<T>(fn: () => T): T {
  const r = within(EVENT, fn);
  if (!r.err) return r.value as T;
  if (r.err instanceof AccountApiError) throw r.err;
  // What ical.js says may quote the event.
  throw new AccountApiError(422, "This event can't be read: its times or its repeat rule can't be used");
}

/**
 * Reads each event, in their order. One that can't be read is left out. `waiting` are those there was no work left for:
 * they may be fine, and another read may get to them.
 */
export async function eachEvent<O, T>(objects: O[], read: (o: O) => T[]): Promise<{ events: T[]; waiting: O[] }> {
  const total = { ...READ };
  const found = new Map<O, T[]>();
  const waiting: O[] = [];
  let unreadable = 0;
  let turn = performance.now();
  const round = async (some: O[], limit: typeof EVENT, over: O[]) => {
    for (const o of some) {
      if (total.steps <= 0 || total.ms <= 0) {
        if (limit === FIRST) waiting.push(o);
        else unreadable++;
        continue;
      }
      const began = performance.now();
      const r = within(limit, () => read(o));
      total.steps -= r.steps;
      total.ms -= performance.now() - began;
      if (!r.err) found.set(o, r.value!);
      else if (r.err instanceof TooMuchWork && limit === FIRST) over.push(o);
      else unreadable++;
      if (performance.now() - turn > TURN_MS) {
        await new Promise((resolve) => setImmediate(resolve));
        turn = performance.now();
      }
    }
  };
  const long: O[] = [];
  await round(objects, FIRST, long);
  await round(long, EVENT, []);
  if (unreadable || waiting.length) log.warn("left out calendar events", { unreadable, waiting: waiting.length });
  return { events: objects.flatMap((o) => found.get(o) ?? []), waiting };
}
