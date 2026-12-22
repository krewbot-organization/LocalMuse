// One rule for every KrewBot search a person's words go into (mail, notes, messages, files, chats, memory): every word
// must appear, "a OR b" for either, and an empty result on several words names one or two key words to try, so a
// search on many words that finds nothing leads somewhere.

/** Words that say what is searched, not what's in it: never offered as the key word to try. */
const FILLER = new Set(
  "the and for with from about into that this what when where your mine our their have has was were are any all email emails mail mails message messages note notes file files document documents chat chats text texts".split(
    " ",
  ),
);

/** A query's plain words (or quoted phrases), each with its "a OR b" alternatives; operators like from: left out. */
export function searchWords(query: string): string[][] {
  const words: string[][] = [];
  let or = false;
  for (const token of query.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? []) {
    if (/^[a-z_]+:./i.test(token)) continue;
    if (token === "OR" && words.length) {
      or = true;
      continue;
    }
    const word = token.replace(/^"|"$/g, "");
    if (!word) continue;
    if (or) words.at(-1)!.push(word);
    else words.push([word]);
    or = false;
  }
  return words;
}

/** A query's most telling word (the longest that isn't filler), for a search that matches its words as written. */
export function keyWord(query: string): string {
  const all = searchWords(query).flat();
  const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const keys = all.filter((w) => plain(w).length >= 3 && !FILLER.has(plain(w)));
  return [...(keys.length ? keys : all)].sort((a, b) => b.length - a.length)[0] ?? query.trim();
}

/**
 * For a search that found nothing: on more than one word (or an "a OR b"), how to widen it, naming one or two of its
 * words to try (the longest that aren't filler); undefined on one word, where there's nothing to drop. `asWritten`: a
 * search that matches the words together as written (the Mac's), which takes no OR.
 */
export function keyWordsHint(query: string, asWritten = false): string | undefined {
  const groups = searchWords(query);
  if (groups.length < 2 && !groups.some((g) => g.length > 1)) return undefined;
  const all = [...new Set(groups.flat())];
  const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const keys = all.filter((w) => plain(w).length >= 3 && !FILLER.has(plain(w)));
  const pick = (keys.length ? keys : all)
    .map((w, i) => ({ w, i }))
    .sort((a, b) => b.w.length - a.w.length || a.i - b.i)
    .slice(0, 2)
    .map(({ w }) => `“${w}”`);
  const words = pick.join(" or ");
  return asWritten
    ? `It looks for the words together, as written: try one or two key words, such as ${words}.`
    : `Every word must appear (or one of a OR b): try one or two key words, such as ${words}.`;
}

/** The hint after a sentence that says nothing was found (" Every word …"), or "" on one word. */
export function widen(query: string, asWritten = false): string {
  const hint = keyWordsHint(query, asWritten);
  return hint ? ` ${hint}` : "";
}
