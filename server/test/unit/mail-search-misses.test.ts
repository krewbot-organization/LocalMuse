// mail_search when the words don't find the mail that's there: several words that don't all appear, a word inside a
// longer one, a page full of mails that only hold the word inside another, and mail that says it in other words. The
// accounts below match as an IMAP server does (each word a substring of the text, "a OR b", from:, in:inbox,
// newer_than:), so the tool is checked over the API every mail provider serves it through.
import { beforeEach, expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import type { MailSummary } from "../../src/mail/types.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { searchWords, wholeWordFirst } from "../../src/search/search-words.ts";

const NOW = Date.parse("2027-03-20T09:00:00Z");
const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const mail = (id: string, daysAgo: number, from: string, subject: string, snippet = "", folder = "Inbox"): MailSummary => ({
  id,
  threadId: `t-${id}`,
  folder,
  from,
  to: "me@example.org",
  subject,
  date: day(daysAgo),
  snippet,
  unread: false,
});

let box: MailSummary[] = [];
/** A second account's mail, when it has one. */
let second: MailSummary[] | undefined;
let more: { more: number; moreAtLeast?: boolean } | undefined;
const asked: string[] = [];

/** As an IMAP server searches: every word (or one of a OR b) inside the text, operators as filters; newest first. */
function search(query: string, max: number, mails = box) {
  asked.push(query);
  const ops = query.match(/\b[a-z_]+:\S+/gi) ?? [];
  const hits = mails
    .filter((m) => {
      const text = `${m.from} ${m.subject} ${m.snippet}`.toLowerCase();
      if (!searchWords(query).every((g) => g.some((w) => text.includes(w.toLowerCase())))) return false;
      return ops.every((op) => {
        const [k, v] = [op.slice(0, op.indexOf(":")).toLowerCase(), op.slice(op.indexOf(":") + 1)];
        if (k === "in") return m.folder?.toLowerCase() === v.toLowerCase();
        if (k === "from") return m.from.toLowerCase().includes(v.toLowerCase());
        if (k === "newer_than") return Date.parse(m.date) >= NOW - parseInt(v) * 86_400_000;
        return true;
      });
    })
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return { messages: hits.slice(0, max), unsearched: [], ...more };
}

const api = {
  list: () => [
    { id: "a", email: "me@example.org", provider: "icloud", connectedAt: 1 },
    ...(second ? [{ id: "b", email: "me@example.net", provider: "yahoo", connectedAt: 2 }] : []),
  ],
  searchMail: async (id: string, q: string, max: number) => search(q, max, id === "b" ? second : box),
  searchFiles: async () => undefined,
} as unknown as AccountsApi;
const connections = {
  usable: () => true,
  refusal: () => undefined,
  permission: () => "allow",
} as unknown as Connections;
const tool = mailCalendarTools(api, {} as Approvals, connections).find((t) => t.name === "mail_search")!;
const run = async (args: object, ctx: Partial<McpCallContext> = {}) =>
  tool.handler({ chatId: "c", timeZone: "UTC", ...ctx } as McpCallContext, args as never);

beforeEach(() => {
  box = [];
  second = undefined;
  more = undefined;
  asked.length = 0;
});

test("several words that don't all appear: the mail with its key words, one at a time, operators kept, marked", async () => {
  box = [
    mail("lunch", 3, "Rosa <rosa@example.org>", "Invitation: Saturday garden lunch"),
    mail("other", 1, "Shop <news@example.com>", "Garden tools on sale"),
  ];
  const r = await run({ query: "from:rosa garden party invitation" });
  const lines = r.text.split("\n");
  expect(lines[0]).toStartWith("No matching email.");
  expect(lines[1]).toBe("No mail has all the words. Mail with “invitation” or “garden”:");
  expect(lines[2]).toContain("message lunch");
  // from:rosa stays: the shop's garden mail is not hers (it comes only among the newest, after).
  expect(lines[3]).toBe("The newest inbox mail of the last 14 days, which may say it in other words:");
  expect(lines.slice(4).map((l) => /message (\S+)/.exec(l)![1])).toEqual(["other"]);
  expect(r.empty).toBeUndefined();
});

test("a word found only inside a longer one: near matches with its stem, marked as such", async () => {
  box = [mail("quote", 20, "Ivo Ferri <ivo@example.net>", "Plumbing estimate for the kitchen")];
  const r = await run({ query: "plumber" });
  expect(r.text).toContain("\nNear matches, with “plum” inside a longer word:\n");
  expect(r.text).toContain("message quote");
  // A code or a short word is searched only as written.
  asked.length = 0;
  await run({ query: "ZZ9Q7" });
  expect(asked.filter((q) => !q.startsWith("in:inbox"))).toEqual(["ZZ9Q7"]);
});

test("nothing matches at all: the newest inbox mail instead, marked, at most ten lines; not for search_everywhere", async () => {
  box = Array.from({ length: 14 }, (_, i) => mail(`n${i}`, i, "Someone <s@example.org>", `Note ${i}`));
  box.push(mail("old", 30, "Someone <s@example.org>", "Old note"), mail("sent", 1, "me@example.org", "Sent note", "", "Sent"));
  const r = await run({ query: "itinerary" });
  const lines = r.text.split("\n");
  expect(lines[0]).toBe("No matching email.");
  expect(lines[1]).toBe("The newest inbox mail of the last 14 days, which may say it in other words:");
  expect(lines.slice(2).map((l) => /message (\S+)/.exec(l)![1])).toEqual(["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8", "n9"]);
  // Still an empty search: the other places are named after it.
  expect(r.empty).toBe(true);

  // search_everywhere lists the newest itself.
  asked.length = 0;
  const quiet = await run({ query: "itinerary" }, { quiet: true });
  expect(quiet.text).toBe("No matching email.");
  // Nor near matches: search_everywhere's sources each answer within seconds.
  expect(asked).toEqual(["itinerary"]);
});

test("near matches and the newest together stay within ten mails", async () => {
  box = Array.from({ length: 12 }, (_, i) => mail(`p${i}`, i, "Ivo <ivo@example.net>", `Plumbing visit ${i}`));
  const lines = (await run({ query: "plumber" })).text.split("\n");
  const ids = lines.filter((l) => l.startsWith("- [")).map((l) => /message (\S+)/.exec(l)![1]);
  // Five near matches, then five of the newest not already shown.
  expect(ids).toEqual(["p0", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]);
});

test("a full page says how many more matched, and how to narrow it", async () => {
  box = Array.from({ length: 10 }, (_, i) => mail(`m${i}`, i, "Shop <deals@example.com>", `Offer ${i} lark`));
  more = { more: 7 };
  const r = await run({ query: "lark" });
  expect(r.text.split("\n").at(-1)).toBe("7 more matched than shown: narrow it (from:, a longer word, a date) or raise max (up to 30).");
  expect((await run({ query: "lark", max: 30 })).text.split("\n").at(-1)).toBe(
    "7 more matched than shown: narrow it (from:, a longer word, a date).",
  );
});

test("a folder with too many matches to count them all says at least", async () => {
  box = Array.from({ length: 10 }, (_, i) => mail(`m${i}`, i, "Shop <deals@example.com>", `Offer ${i} lark`));
  more = { more: 490, moreAtLeast: true };
  expect((await run({ query: "lark" })).text.split("\n").at(-1)).toStartWith("At least 490 more matched than shown:");
});

test("an OR or brackets don't come apart into words searched alone; the newest still come", async () => {
  box = [mail("bill", 1, "Ivo <ivo@example.net>", "Your bill")];
  for (const query of ["invoice OR receipt", "(from:ana OR from:ivo) invoice march"]) {
    asked.length = 0;
    const r = await run({ query });
    expect(asked).toEqual([query, "in:inbox newer_than:14d"]);
    expect(r.text).toContain("The newest inbox mail of the last 14 days");
  }
});

test("with two accounts, the newest are the newest of both", async () => {
  box = Array.from({ length: 10 }, (_, i) => mail(`a${i}`, 2 + i, "A <a@example.org>", `Old ${i}`));
  second = [mail("b0", 0, "B <b@example.net>", "Today")];
  const ids = (await run({ query: "zzz" })).text
    .split("\n")
    .filter((l) => l.startsWith("- ["))
    .map((l) => /message (\S+)/.exec(l)![1]);
  expect(ids[0]).toBe("b0");
  expect(ids).toHaveLength(10);
});

test("a search that finds its mail without a full page runs no other search and adds nothing", async () => {
  box = [mail("one", 2, "Rosa <rosa@example.org>", "Garden lunch")];
  const r = await run({ query: "garden lunch" });
  expect(asked).toEqual(["garden lunch"]);
  expect(r.text.split("\n")).toHaveLength(1);
});

test("a page of mails holding the word inside another word puts the ones that name it whole first", () => {
  const hits = [
    { id: 1, from: "Larkspur Garden <news@larkspur.example.com>", subject: "Spring sale" },
    { id: 2, from: "Shop <deals@skylark.example.com>", subject: "Weekly offers" },
    { id: 3, from: "Lark Tailoring <hello@tailor.example.com>", subject: "Your fitting" },
    { id: 4, from: "Ana <ana@example.org>", subject: "Re: lark-themed party" },
  ];
  expect(wholeWordFirst(hits, "lark", (h) => `${h.from}\n${h.subject}`).map((h) => h.id)).toEqual([3, 4, 1, 2]);
  // Operators aren't words; nothing to rank by leaves the order alone.
  expect(wholeWordFirst(hits, "newer_than:7d", (h) => h.from).map((h) => h.id)).toEqual([1, 2, 3, 4]);
});
