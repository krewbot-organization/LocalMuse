// The lines a scheduled run ends its report with (turn-runner.ts RUN_ENDING): `Result: …`, `Tell the user: yes|no`,
// `Could do the task: yes|no` and, for a watch that ends, `Found: yes`. A model doesn't always write them as asked ("Notify user: no", "**Tell user:**
// yes", "Report to the user: …"): close wordings count, in any case, with or without Markdown around them.

/** Before a label: spaces, Markdown (bold, a list dash, a quote, a heading, \x60 = a backtick). After it: Markdown, then : or a dash. */
const LEAD = String.raw`^[\t >*_#\x60-]*`;
const SEP = String.raw`[*_\x60\t ]*[:\u2013\u2014-][*_\x60\t ]*`;
const TELL_LABEL = String.raw`(?:tell|notify|report\s+to|inform|alert|message)(?:\s+the)?\s+user`;
const TELL = new RegExp(`${LEAD}${TELL_LABEL}${SEP}(.*)$`, "im");
const FOUND = new RegExp(`${LEAD}found${SEP}(yes|no)\\b`, "im");
const COULD_LABEL = String.raw`(?:could|was\s+able\s+to|able\s+to)\s+do\s+(?:the|this|my)\s+(?:task|job)`;
const COULD_NOT = new RegExp(`${LEAD}${COULD_LABEL}${SEP}no\\b(?!\\s+(?:problems?|issues?|trouble|errors?)\\b)`, "im");
/** A run that ended well but says it couldn't do its task (couldn't sign in, most checks didn't finish): a failed one. */
export const couldNot = (text: string) => COULD_NOT.test(text);
const RESULT = new RegExp(`${LEAD}result[*_\\x60\\t ]*:[*_\\x60\\t ]*(.+)$`, "im");
/** What the Result line says, without Markdown around it. */
export const resultSaid = (text: string) => RESULT.exec(text)?.[1]?.replace(/[*_`\s]+$/, "") || undefined;
/**
 * The Result line, a Could do the task: yes/no line, a Found: yes/no line, and a tell line's label (its yes/no goes with it; a sentence in its place
 * stays). A list item that starts "Found: 2 flats…" is part of the report: only the yes/no line goes.
 */
const RESULT_LINE = new RegExp(`(?:^[\\t >*_#\\x60]*result${SEP}.*$|${LEAD}(?:found|${COULD_LABEL})${SEP}(?:yes|no)\\b.*$)`, "gim");
const NOT_REACHED_LABEL = String.raw`not\s+(?:yet\s+)?reached`;
const NOT_REACHED = new RegExp(`${LEAD}${NOT_REACHED_LABEL}${SEP}(.*)$`, "gim");
const TELL_LINE = new RegExp(`${LEAD}${TELL_LABEL}${SEP}(.*)$`, "gim");

export interface RunLines {
  /** yes: tell the user; no: stay quiet; undefined: no such line. A sentence in place of yes/no counts as yes. */
  tell?: "yes" | "no";
  found: boolean;
  /** The `Not reached:` line's items (notReachedItems); left out without one, or when it names none. */
  notReached?: string[];
  /** The report without those lines. */
  report: string;
}

/** What a watch's next runs see of a report: this many lines and characters in all, each line's start. */
const KEPT_LINES = 10;
const KEPT_CHARS = 800;
const LINE_MAX = 200;

/**
 * A watch's report, shortened for its next runs. Every line keeps its start, so an item isn't lost for coming after a
 * long opening (the runs then told it again as new). Of a report with too many lines the list items stay, and what is
 * still left out is counted.
 */
export function shortReport(report: string): string {
  let lines = report
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const items = lines.filter((l) => /^([-*•]|\d+[.)]) /.test(l));
  if (lines.length > KEPT_LINES && items.length) lines = items;
  const more = lines.length > KEPT_LINES ? ` and ${lines.length - KEPT_LINES} more` : "";
  lines = lines.slice(0, KEPT_LINES);
  // A line's share leaves room for the space before the next one.
  const share = Math.min(LINE_MAX, Math.floor((KEPT_CHARS - more.length) / lines.length) - 1);
  return lines.map((l) => (l.length > share ? `${l.slice(0, share - 1)}…` : l)).join(" ") + more;
}

const plain = (s: string) => s.replace(/[*_`]+/g, "").trim();

export function runLines(text: string): RunLines {
  const value = TELL.exec(text)?.[1];
  const said = value === undefined ? undefined : plain(value);
  const tell = said === undefined ? undefined : /^no\b/i.test(said) ? "no" : said ? "yes" : undefined;
  const report = text
    .replace(RESULT_LINE, "")
    .replace(TELL_LINE, (_line, rest: string) => (/^(yes|no)\b/i.test(plain(rest)) ? "" : plain(rest)))
    .trim();
  // The last one (the caller gives only the run's closing text, after its last tool call).
  const notReached = notReachedItems([...text.matchAll(NOT_REACHED)].at(-1)?.[1] ?? "");
  return {
    ...(tell ? { tell } : {}),
    found: FOUND.exec(text)?.[1]?.toLowerCase() === "yes",
    ...(notReached.length ? { notReached } : {}),
    report,
  };
}

/** A run names this many items not reached at most, each this long at most (its next brief shows them all). */
export const NOT_REACHED_MAX = 20;
export const NOT_REACHED_CHARS = 40;
/** Words in one name at most: a name, not a sentence. */
const NOT_REACHED_WORDS = 6;
/** The whole line says there's none: "none", "nothing (all 9 done)", "n/a", "all done", "-". A list never does. */
const NONE =
  /^(?:(?:none|nothing|no\s+items?|n\/a)\.?(?:\s*[,:(\u2013\u2014-][^;]*)?|all\s+(?:items?\s+)?(?:done|reached|tried)\b[^;]*|-+)$/i;

/**
 * The items of a `Not reached: a; b; c` line, as short names for the next run's brief. They came from a run that may
 * have read web pages, so they're kept as data only: letters, digits, spaces and plain punctuation, each cut at
 * NOT_REACHED_CHARS, at most NOT_REACHED_MAX, no repeats. Nothing that could start a line or quote out of the list.
 */
export function notReachedItems(said: string): string[] {
  const out: string[] = [];
  if (NONE.test(plain(said))) return out;
  for (const raw of plain(said).split(/[;\n]/)) {
    const item = raw
      .normalize("NFKC")
      .replace(/[^\p{L}\p{N} .,&'()/#:+-]/gu, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s.,:;-]+|[\s.,:;-]+$/g, "");
    if (!item) continue;
    const words = item.split(" ");
    const short = words.length > NOT_REACHED_WORDS ? `${words.slice(0, NOT_REACHED_WORDS).join(" ")}…` : item;
    const cut = short.length > NOT_REACHED_CHARS ? `${short.slice(0, NOT_REACHED_CHARS - 1).trimEnd()}…` : short;
    if (!out.some((o) => o.toLowerCase() === cut.toLowerCase())) out.push(cut);
    if (out.length === NOT_REACHED_MAX) break;
  }
  return out;
}

const COVERED = new RegExp(`${LEAD}covered${SEP}(.*)$`, "i");
/** A line of ids alone, as a list below `Covered:` has them. */
const IDS = /^[\s>*•[`-]*(?:gmail|cal|app|todo):\S/;
/** A brief is a few lines: more ids than this isn't what it said. */
const COVERED_MAX = 10;

/** A morning brief's `Covered: gmail:…, todo:…` line (or list): the ids it names, and the text without it. */
export function coveredLine(text: string): { ids: string[]; text: string } {
  const kept: string[] = [];
  let named: string | undefined;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rest = COVERED.exec(lines[i]!)?.[1]?.trim();
    const list = rest === "" && IDS.test(lines[i + 1] ?? "");
    // "Covered: insurance pays" is the report's own.
    if (rest === undefined || !(list || IDS.test(rest) || /^\W*none\W*$/i.test(rest))) {
      kept.push(lines[i]!);
      continue;
    }
    named = rest;
    if (list) while (IDS.test(lines[i + 1] ?? "")) named += `, ${lines[++i]!.trim()}`;
  }
  const ids = (named ?? "")
    .split(/[>\s,;`*•[\]-]+(?=(?:gmail|cal|app|todo):)/)
    .map((id) => id.replace(/[\s,;.`*\]]+$/, ""))
    .filter((id) => /^(?:gmail|cal|app|todo):\S/.test(id));
  return { ids: ids.slice(0, COVERED_MAX), text: kept.join("\n") };
}
