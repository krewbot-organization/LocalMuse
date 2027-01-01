// Whether a message names a time at all: the check without a model that comes before one reads it for a promise. It's wide on
// purpose ("I saw him on Friday" passes, the model sorts that out); what it lets through costs a few tokens, what it stops is
// never read. One pattern for mail here and for texts on the Mac, which gets it with the call: so nothing but what JavaScript
// (flags "iu") and Apple's NSRegularExpression both know, no \b, and lookbehinds of one character. Both sides compare composed
// letters (NFC). protocol/fixtures/texts/time-words.json has the pattern and the sentences both are tested with.
import { bent, LOCALES, TODAY, TOMORROW } from "./named-day.ts";

const every = (n: number, options: Intl.DateTimeFormatOptions, date: (i: number) => Date) =>
  LOCALES.flatMap((l) => Array.from({ length: n }, (_, i) => new Intl.DateTimeFormat(l, { ...options, timeZone: "UTC" }).format(date(i))));
const weekdays = every(7, { weekday: "long" }, (i) => new Date(Date.UTC(2027, 0, 4 + i)))
  // "segunda-feira" is mostly just "segunda".
  .map((w) => w.split("-")[0]!);
const months = every(12, { month: "long" }, (i) => new Date(Date.UTC(2027, i, 15)));
/** "may" and "mars" are words of their own: a month counts only next to a number. */
const month = `(?:${[...new Set(months.map(bent)), "jan|feb|mar|apr|jun|jul|aug|sept?|oct|okt|nov|dec|dez|déc|dic|abr|ago|set"].join("|")})\\.?`;

const TIMES = [
  ...new Set(weekdays.map(bent)),
  "tues?|wed|thu(?:rs?)?|fri",
  // "mon" is French for "my", "sat" and "sun" are words.
  "(?:on|by|til|till|until|next|this) (?:mon|sat|sun)",
  TODAY,
  TOMORROW,
  "übermorgen|après-demain|pasado mañana|dopodomani|depois de amanhã|overmorgen|pojutrze|i övermorgon",
  "(?:by|before|until|till|at|around) (?:noon|midnight|\\d{1,2})|(?:this|next) (?:week|weekend|month)|end of (?:the )?(?:day|week|month)|eod|eow|weekend",
  "in (?:an?|one|two|three|a few|\\d{1,2}) (?:hours?|days?|weeks?)",
  "(?:diese|nächste|kommende)[nrs]? (?:woche|monat|wochenende)|wochenende|(?:bis|um|gegen|ab) \\d{1,2}|heut abend|in (?:einer|\\d{1,2}) (?:stunden?|tagen|wochen?)",
  "(?:cette|la) semaine(?: prochaine)?|semaine prochaine|week-end|(?:avant|vers|à) \\d{1,2} ?h|dans (?:une|\\d{1,2}) (?:heures?|jours?|semaines?)",
  "(?:esta|próxima) semana|semana que viene|fin de semana|(?:antes de|a) las \\d{1,2}|en (?:una|\\d{1,2}) (?:horas?|días?|semanas?)",
  "(?:questa|prossima) settimana|settimana prossima|(?:entro|alle|per le) (?:le )?\\d{1,2}|(?:tra|fra) (?:un|una|\\d{1,2}) (?:ore|ora|giorni|settimane?)",
  "semana que vem|fim de semana|(?:até|às) (?:as |às )?\\d{1,2}|(?:daqui a|em) \\d{1,2} (?:horas?|dias?|semanas?)",
  "(?:deze|volgende) week|(?:voor|om|rond) \\d{1,2} uur|over (?:een|\\d{1,2}) (?:uur|dagen|weken|week)",
  "(?:w tym|w przyszłym|przyszłym) tygodniu|(?:o|do|przed) \\d{1,2}|za (?:\\d{1,2} )?(?:godzin\\p{L}*|dni|tydzień|tygodnie)",
  "(?:den här|nästa) vecka\\p{L}*|helgen|(?:före|innan|kl\\.?) \\d{1,2}|om (?:en|\\d{1,2}) (?:timm\\p{L}*|dagar|veck\\p{L}*)",
  "the \\d{1,2}(?:st|nd|rd|th)|(?:am|zum|bis zum|le|el|il|op|den) \\d{1,2}\\.?",
  `\\d{1,2}(?:st|nd|rd|th|\\.|er|º)? (?:of |de )?${month}`,
  `${month} \\d{1,2}(?:st|nd|rd|th)?`,
  "\\d{1,2} ?(?:am|pm|uhr|h)|\\d{1,2}[:h]\\d{2}",
  "\\d{4}-\\d{2}-\\d{2}|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|\\d{1,2}\\.\\d{1,2}\\.(?:\\d{2,4})?|\\d{1,2}\\.(?:0[1-9]|1[0-2])",
];

/** The pattern's source; the flags are "iu". */
export const TIME_WORDS = `(?<![\\p{L}\\d.,:/$€£-])(?:${TIMES.join("|")})(?![\\p{L}\\d/%€$£])`;
const PATTERN = new RegExp(TIME_WORDS, "iu");

export const namesTime = (text: string) => PATTERN.test(text.normalize("NFC"));
