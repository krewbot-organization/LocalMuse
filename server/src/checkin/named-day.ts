// Whether a sentence really names a day a model read out of it. The model works the day out ("Friday" in Tuesday's mail);
// this only says whether the words fit it, in the languages below. What it can't tell ("end of the week", "in two days")
// counts as not named.
import { addDays } from "../memory/facts.ts";

export const LOCALES = ["en", "de", "fr", "es", "it", "pt", "nl", "pl", "sv"];
export const TODAY =
  "today|tonight|tonite|2nite|this (?:morning|afternoon|evening)|heute|aujourd['’]hui|ce soir|hoy|esta (?:tarde|noche|noite)|oggi|stasera|hoje|vandaag|vanochtend|vanmiddag|vanavond|dzisiaj|dziś|idag|i dag|ikväll|i kväll";
export const TOMORROW =
  "tomorrow|tmrw|tmr|tmw|2moro|2morrow|morgen(?:ochtend|middag|avond)?|demain|mañana|domani|amanhã|jutro|imorgon|i morgon";
/** "next Friday" can be the one after the coming one. */
const NEXT =
  /(?<!\p{L})(?:next|nächst\p{L}*|kommend\p{L}*|prochain\p{L}*|próxim\p{L}*|prossim\p{L}*|volgende|przyszł\p{L}*|nästa)(?!\p{L})/iu;
const MAX_AHEAD = 366;

const words = (alternatives: string) => new RegExp(`(?<!\\p{L})(?:${alternatives})(?!\\p{L})`, "iu");
/** "vrijdagmiddag", "Freitagabend", "fredagskväll": one word in Dutch, German and Swedish. */
const PART = "(?:ochtend|middag|avond|morgen|vormittag|mittag|nachmittag|abend|morgon|förmiddag|eftermiddag|kväll)?";
/** Names as they're also bent: "piątek" and "piątku", "Freitag" and "Freitags". */
export const bent = (name: string) => {
  if (name.length <= 4) return name;
  if (name.endsWith("ek")) return `${name.slice(0, -2)}(?:ek|k\\p{L}{1,3})`;
  return `${name.slice(0, -1)}\\p{L}{0,3}${/(?:[dt]ag|woch)$/i.test(name) ? PART : ""}`;
};

/** "Tues" and "Thurs", as people write them. */
const BRIEF: Record<string, string> = { Tue: "tues?", Thu: "thu(?:rs?)?" };

const names = (options: Intl.DateTimeFormatOptions, at: Date, short: boolean) =>
  words(
    LOCALES.flatMap((l) => {
      const of = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(l, { ...o, timeZone: "UTC" }).format(at).replace(/\.$/, "");
      const long = of(options);
      // "segunda-feira" is mostly just "segunda".
      const first = l === "pt" ? long.split("-")[0]! : long;
      const brief = Object.fromEntries(Object.keys(options).map((k) => [k, "short"])) as Intl.DateTimeFormatOptions;
      return [bent(long), bent(first), ...(short || l === "en" ? [BRIEF[of(brief)] ?? of(brief)] : [])];
    }).join("|"),
  );

/** `text` was written on day `written` (both days YYYY-MM-DD) and names `day`, which is that day or later. */
export function namesDay(text: string, day: string, written: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || day < written || day > addDays(written, MAX_AHEAD)) return false;
  const t = text.normalize("NFC");
  if (day === written && words(TODAY).test(t)) return true;
  if (day === addDays(written, 1) && words(TOMORROW).test(t)) return true;
  const at = new Date(`${day}T12:00:00Z`);
  if (day > written && day <= addDays(written, NEXT.test(t) ? 14 : 7) && names({ weekday: "long" }, at, false).test(t)) return true;
  const d = at.getUTCDate();
  const m = at.getUTCMonth() + 1;
  // 2027-01-07, 7.1.; 1/7 is another day in another country, so only one that can't be read both ways counts.
  const numbers = [day, `0?${d}\\.\\s?0?${m}(?:\\.|\\b)`, ...(d > 12 || d === m ? [`0?${d}[/-]0?${m}`, `0?${m}[/-]0?${d}`] : [])];
  if (new RegExp(`(?<![\\d.,/-])(?:${numbers.join("|")})(?![\\d/-])`, "u").test(t)) return true;
  // "January 7", "7 janvier", "the 7th", "am 7."; a bare 7 is no day.
  const number = `(?<![\\d:.,/$€£]|[$€£]\\s)0?${d}`;
  if (new RegExp(`${number}(?!\\d|[:.,]\\d|\\s?(?:am|pm|uhr|%|€|\\$|£))`, "iu").test(t) && names({ month: "long" }, at, true).test(t))
    return true;
  return (
    day <= addDays(written, 31) &&
    new RegExp(`${number}(?:st|nd|rd|th)(?!\\p{L})|(?<!\\p{L})(?:am|zum|bis|vom) 0?${d}\\.(?!\\d)`, "iu").test(t)
  );
}
