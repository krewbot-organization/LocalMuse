// When a schedule fires (design §12). A schedule is either one time ("at", a local date-time) or
// recurring (a 5-field cron expression), both read in the time zone of the device it was created from.

export type When = { at: string } | { cron: string; skip?: string[] };

/** A skip entry: one local date (2026-12-24) or an inclusive range (2026-12-21/2027-01-03). */
const SKIP = /^(\d{4}-\d{2}-\d{2})(?:\/(\d{4}-\d{2}-\d{2}))?$/;

/** The last day of the skip date or range that a local date (YYYY-MM-DD) falls on; undefined when it isn't skipped. */
function skippedUntil(skip: string[] | undefined, day: string): string | undefined {
  for (const s of skip ?? []) {
    const m = SKIP.exec(s);
    if (m && day >= m[1]! && day <= (m[2] ?? m[1]!)) return m[2] ?? m[1]!;
  }
  return undefined;
}

interface LocalTime {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  weekday: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock fields of an instant in a time zone. */
export function localTime(ms: number, tz: string): LocalTime {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  const parts: Record<string, string> = {};
  for (const p of f.formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday!]!,
  };
}

/**
 * The instant a local date-time ("2026-11-08T09:30") happens in a time zone. In a DST gap the time is
 * moved forward by the gap; in an overlap the first occurrence wins.
 */
export function localToInstant(local: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) throw new Error(`Expected a local time like 2026-11-08T09:30, got "${local}"`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  if (new Date(asUtc).toISOString().slice(0, 16) !== local) throw new Error(`Invalid calendar date or time "${local}"`);
  // Try the offsets in effect around that moment; pick the earliest instant that shows this wall time.
  const candidates = [-36, -12, 0, 12, 36].map((hrs) => asUtc - offsetMs(asUtc + hrs * 3600_000, tz));
  const exact = candidates.filter((c) => sameWall(localTime(c, tz), y, mo, d, h, mi)).sort((a, b) => a - b);
  if (exact.length) return exact[0]!;
  // DST gap: the wall time doesn't exist; use the earlier offset, which lands after the gap.
  return asUtc - offsetMs(asUtc - 12 * 3600_000, tz);
}

/** The last instant of a schedule's end: a local date's whole day counts, a local date-time's whole minute. */
export function endInstant(until: string, tz: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return localToInstant(until, tz) + 59_999;
  localToInstant(`${until}T00:00`, tz); // a date that doesn't exist throws
  const next = new Date(Date.parse(`${until}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return localToInstant(`${next}T00:00`, tz) - 1;
}

function sameWall(t: LocalTime, y: number, mo: number, d: number, h: number, mi: number) {
  return t.year === y && t.month === mo && t.day === d && t.hour === h && t.minute === mi;
}

/**
 * An instant ("2026-12-21T14:30:00.000Z", or in ms) as the time in a time zone, with its offset:
 * "2026-12-21T09:30-05:00". A local time ("2026-12-21T09:30") is one in that zone. A date alone (an all-day event) and
 * anything that isn't a time stay as they are.
 */
export function withOffset(at: string | number, tz: string): string {
  const iso = typeof at === "number" ? new Date(at).toISOString() : at;
  if (Number.isNaN(Date.parse(iso)) || /^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d+)?)?$/.exec(iso);
  const ms = local ? localToInstant(local[1]!, tz) : Date.parse(iso);
  const offset = offsetMs(ms, tz) / 60_000;
  const wall = new Date(ms + offset * 60_000).toISOString().slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${wall}${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

/** A time as withOffset shows it, with the seconds that the Mac app's date parser needs. Anything else stays as it is. */
export function withSeconds(value: string): string {
  return value.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, "$1:00$2");
}

/** The time zone's offset from UTC at an instant. */
function offsetMs(ms: number, tz: string): number {
  const t = localTime(ms, tz);
  const wall = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute);
  return wall - Math.floor(ms / 60_000) * 60_000;
}

// ---- cron ----

interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  dayRestricted: boolean;
  weekdayRestricted: boolean;
}

const FIELDS: Array<[name: string, min: number, max: number]> = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
];

/** Parses "m h dom mon dow" with *, lists, ranges and steps. Day of week 0 and 7 are Sunday. */
export function parseCron(expr: string): Cron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`A cron expression has 5 fields (minute hour day month weekday), got "${expr}"`);
  const sets = fields.map((f, i) => parseField(f, ...FIELDS[i]!));
  const weekday = new Set([...sets[4]!].map((d) => d % 7));
  return {
    minute: sets[0]!,
    hour: sets[1]!,
    day: sets[2]!,
    month: sets[3]!,
    weekday,
    dayRestricted: fields[2] !== "*",
    weekdayRestricted: fields[4] !== "*",
  };
}

function parseField(field: string, name: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const item of field.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
    if (!m) throw new Error(`Bad ${name} field "${field}"`);
    const step = m[4] ? Number(m[4]) : 1;
    let lo = min;
    let hi = max;
    if (m[1] !== "*") {
      lo = Number(m[2]);
      hi = m[3] !== undefined ? Number(m[3]) : m[4] ? max : lo;
    }
    if (lo < min || hi > max || lo > hi || step < 1) throw new Error(`Bad ${name} field "${field}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

function dayMatches(c: Cron, t: LocalTime): boolean {
  // Standard cron: when both day fields are restricted, either may match.
  if (c.dayRestricted && c.weekdayRestricted) return c.day.has(t.day) || c.weekday.has(t.weekday);
  if (c.dayRestricted) return c.day.has(t.day);
  if (c.weekdayRestricted) return c.weekday.has(t.weekday);
  return true;
}

/** The first minute strictly after `afterMs` that matches, or undefined within ~5 years. */
export function nextCron(expr: string | Cron, afterMs: number, tz: string): number | undefined {
  const c = typeof expr === "string" ? parseCron(expr) : expr;
  let ms = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = afterMs + 5 * 366 * 86_400_000;
  // Walk in UTC (so DST is handled by the zone) and jump over whole hours and days that can't match.
  while (ms < limit) {
    const t = localTime(ms, tz);
    const skipDay = !c.month.has(t.month) || !dayMatches(c, t);
    if (skipDay || !c.hour.has(t.hour)) {
      // A forward clock change can put the jump beyond midnight or the next matching hour.
      const target = ms + ((skipDay ? 23 - t.hour : 0) * 60 + 60 - t.minute) * 60_000;
      const advance = offsetMs(target, tz) - offsetMs(ms, tz);
      ms = advance > 0 && target - advance > ms ? target - advance : target;
      continue;
    }
    if (!c.minute.has(t.minute)) {
      ms += 60_000;
      continue;
    }
    return ms;
  }
  return undefined;
}

/** Validates a schedule's timing; returns an error message or undefined. */
export function validateWhen(when: When, tz: string): string | undefined {
  if (!isValidTimeZone(tz)) return `Unknown time zone "${tz}"`;
  try {
    if ("at" in when) localToInstant(when.at, tz);
    else if (when.skip?.some((d) => !SKIP.test(d) || (d.slice(11) && d.slice(11) < d.slice(0, 10))))
      return `Skip dates are local dates like 2026-12-24 or ranges like 2026-12-21/2027-01-03 (YYYY-MM-DD)`;
    else if (nextRun(when, tz, Date.now()) === undefined) return `"${when.cron}" never happens`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

/** When the schedule next fires after `afterMs`; one-time schedules fire once. */
export function nextRun(when: When, tz: string, afterMs: number): number | undefined {
  if ("at" in when) {
    const at = localToInstant(when.at, tz);
    return at > afterMs ? at : undefined;
  }
  const c = parseCron(when.cron);
  const limit = afterMs + 5 * 366 * 86_400_000;
  let t = nextCron(c, afterMs, tz);
  while (t !== undefined && t < limit) {
    const d = localTime(t, tz);
    const until = skippedUntil(when.skip, `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`);
    if (!until) return t;
    // On to the day after.
    const [year, month, day] = until.split("-").map(Number) as [number, number, number];
    const last = Math.min(day, month > 12 ? 31 : new Date(Date.UTC(year, month, 0)).getUTCDate());
    const after = Date.UTC(year, Math.min(month, 12) - 1, last + 1);
    if (after > limit + 86_400_000) return undefined;
    t = nextCron(c, Math.max(t, localToInstant(`${new Date(after).toISOString().slice(0, 10)}T00:00`, tz) - 1), tz);
  }
  return undefined;
}

/** In the person's day (these local hours): undefined; else, or always with `next`, when their next day starts. */
export function dayStart(now: number, hours: { startHour: number; endHour: number }, tz: string, next = false): number | undefined {
  const { hour } = localTime(now, tz);
  if (!next && hour >= hours.startHour && hour < hours.endHour) return undefined;
  const date = (at: number) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(at);
  const start = `${String(hours.startHour).padStart(2, "0")}:00`;
  const today = localToInstant(`${date(now)}T${start}`, tz);
  return today > now ? today : localToInstant(`${date(now + 86_400_000)}T${start}`, tz);
}

/** The next `count` times a schedule fires (clients schedule reminders from these). */
export function upcoming(when: When, tz: string, afterMs: number, count: number): number[] {
  const out: number[] = [];
  let t = afterMs;
  while (out.length < count) {
    const n = nextRun(when, tz, t);
    if (n === undefined) break;
    out.push(n);
    t = n;
    if ("at" in when) break;
  }
  return out;
}

/**
 * The shortest time between two runs of a recurring schedule, looked at over the next 8 days (enough for any
 * weekly pattern; at most 2,000 runs, which a schedule every 6 minutes reaches): undefined for a one-time one.
 */
export function shortestGapMs(when: When, tz: string, afterMs: number): number | undefined {
  if ("at" in when) return undefined;
  const until = afterMs + 8 * 86_400_000;
  let shortest: number | undefined;
  let prev = nextRun(when, tz, afterMs);
  for (let i = 0; prev !== undefined && prev < until && i < 2000; i++) {
    const next = nextRun(when, tz, prev);
    if (next === undefined) break;
    if (shortest === undefined || next - prev < shortest) shortest = next - prev;
    prev = next;
  }
  return shortest;
}

/** The start of the person's day, for what's counted by day. */
export const startOfDay = (ms: number, tz: string): number => localToInstant(`${withOffset(ms, tz).slice(0, 10)}T00:00`, tz);
