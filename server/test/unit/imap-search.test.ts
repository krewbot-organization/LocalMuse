// mail_search's query as the one IMAP search asked in each folder: several words went as one phrase, and
// "from:anna OR to:anna" looked for the word "OR" in mails both from and to her.
import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { toImapSearch } from "../../src/mail/imap-mail.ts";

const require = createRequire(import.meta.url);
const { searchCompiler } = require(join(dirname(require.resolve("imapflow")), "search-compiler.js"));

type Part = { value: string } | Part[];
const now = Date.UTC(2026, 11, 21);
/** As sent to the server. */
const sent = (query: string) => {
  const text = (p: Part): string => (Array.isArray(p) ? `(${p.map(text).join(" ")})` : p.value);
  const parts: Part[] = searchCompiler({ capabilities: new Map(), enabled: new Set() }, toImapSearch(query, now));
  return parts.map(text).join(" ");
};

test("every word must appear, a quoted phrase as one; the operators too, also one given twice", () => {
  expect(sent("violin")).toBe("TEXT violin");
  expect(sent('violin "shelf 4" workroom')).toBe("TEXT violin TEXT shelf 4 TEXT workroom");
  expect(sent("from:anna is:unread")).toBe("FROM anna UNSEEN");
  expect(sent("from:anna violin newer_than:7d")).toBe("FROM anna SINCE 14-Dec-2026 TEXT violin");
  expect(sent("to:anna to:ida")).toBe("TO anna TO ida");
  expect(sent("in:inbox")).toBe("ALL");
});

test("a OR b matches either, between words and operators alike, with the rest of the query", () => {
  expect(sent("from:anna OR to:anna")).toBe("OR FROM anna TO anna");
  expect(sent('from:anna "shelf 4" OR cellar violin')).toBe("FROM anna OR TEXT shelf 4 TEXT cellar TEXT violin");
  expect(sent('(estimate OR "strings fitted") OR from:workroom')).toBe("OR OR TEXT estimate TEXT strings fitted FROM workroom");
  expect(sent("a1 OR b1 c1 OR d1")).toBe("OR TEXT a1 TEXT b1 OR TEXT c1 TEXT d1");
});

test("an OR with nothing on one side is never searched for as a word; nor is a date that isn't one", () => {
  expect(sent("subject: OR from: OR newer_than:7d varnish")).toBe("SINCE 14-Dec-2026 TEXT varnish");
  expect(sent("varnish in:inbox OR from:anna")).toBe("FROM anna TEXT varnish");
  expect(sent("OR varnish OR")).toBe("TEXT varnish");
  expect(sent("varnish after:soon")).toBe("TEXT varnish");
});
