// A date field (<input type=date> and its kin) isn't typed into: Chrome's own control takes keys segment by segment in
// the browser's locale (month first in one, day first in another), and a whole date typed there can land in the
// wrong segments. Its value is set whole instead, in the form the field keeps (2027-05-21 for a date), with
// the input and change events a person's typing fires.

/** The input types whose value is set whole. */
export const DATE_TYPES = ["date", "datetime-local", "month", "time", "week"] as const;
export type DateType = (typeof DATE_TYPES)[number];

const pad = (n: number | string, width = 2) => String(n).padStart(width, "0");

/** Year, month and day from the text: 2027-05-21 (or with / or .), or 21/05/2027 when the day can't be the month. */
function ymd(text: string): { y: number; m: number; d: number } | string {
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (iso) return { y: +iso[1]!, m: +iso[2]!, d: +iso[3]! };
  const local = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(text);
  if (local) {
    const [a, b, y] = [+local[1]!, +local[2]!, +local[3]!];
    // One way round only: 21/05/2027 is the 21st, 05/21/2027 too. 03/08/1974 could be either.
    if (a > 12 && b <= 12) return { y, m: b, d: a };
    if (b > 12 && a <= 12) return { y, m: a, d: b };
    if (a === b) return { y, m: a, d: b };
    return `“${text}” could be day/month or month/day: type the date as YYYY-MM-DD (e.g. ${y}-${pad(b)}-${pad(a)}).`;
  }
  return `Type the date as YYYY-MM-DD (e.g. 2027-05-21), not “${text}”.`;
}

function validDay(y: number, m: number, d: number): boolean {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** HH:MM or HH:MM:SS from the text (24-hour, or with am/pm). */
function hm(text: string): string | undefined {
  const t = /^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*([ap]\.?m\.?)?$/i.exec(text.trim());
  if (!t || (t[2] === undefined && !t[4])) return undefined;
  let h = +t[1]!;
  const min = +(t[2] ?? 0);
  if (t[4]) {
    if (h < 1 || h > 12) return undefined;
    h = (h % 12) + (/^p/i.test(t[4]) ? 12 : 0);
  }
  if (h > 23 || min > 59 || (t[3] !== undefined && +t[3] > 59)) return undefined;
  return `${pad(h)}:${pad(min)}${t[3] !== undefined ? `:${t[3]}` : ""}`;
}

/** The value a date field of this type keeps for the text typed, or why it can't take it (for the agent). */
export function dateFieldValue(type: DateType, raw: string): { value: string } | { error: string } {
  const text = raw.trim();
  if (!text) return { value: "" };
  if (type === "time") {
    const time = hm(text);
    return time ? { value: time } : { error: `Type the time as HH:MM (e.g. 14:30), not “${text}”.` };
  }
  if (type === "week") {
    const w = /^(\d{4})-?W(\d{1,2})$/i.exec(text);
    return w && +w[2]! >= 1 && +w[2]! <= 53
      ? { value: `${w[1]}-W${pad(w[2]!)}` }
      : { error: `Type the week as YYYY-Www (e.g. 2027-W20), not “${text}”.` };
  }
  if (type === "month") {
    const iso = /^(\d{4})[-/.](\d{1,2})$/.exec(text);
    const local = /^(\d{1,2})[-/.](\d{4})$/.exec(text);
    const [y, mo] = iso ? [iso[1], iso[2]] : local ? [local[2], local[1]] : [];
    return y && mo && +mo >= 1 && +mo <= 12
      ? { value: `${y}-${pad(mo)}` }
      : { error: `Type the month as YYYY-MM (e.g. 2027-05), not “${text}”.` };
  }
  const [day, time] = type === "datetime-local" ? splitDateTime(text) : [text, undefined];
  const d = ymd(day);
  if (typeof d === "string") return { error: d };
  if (!validDay(d.y, d.m, d.d)) return { error: `${day} isn't a date.` };
  const date = `${pad(d.y, 4)}-${pad(d.m)}-${pad(d.d)}`;
  if (type === "date") return { value: date };
  const t = time === undefined ? undefined : hm(time);
  return t ? { value: `${date}T${t}` } : { error: `Type the date and time as YYYY-MM-DDTHH:MM (e.g. 2027-05-21T16:45), not “${text}”.` };
}

function splitDateTime(text: string): [string, string | undefined] {
  const m = /^(\S+?)(?:T|\s+)(\d.*)$/i.exec(text);
  return m ? [m[1]!, m[2]!.trim()] : [text, undefined];
}
