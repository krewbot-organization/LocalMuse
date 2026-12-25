// search_everywhere with mail apps connected through Composio (Gmail, Outlook): each account is searched with the
// query, a miss shows its newest inbox mail, one whose reading asks or is off is only named. A stand-in for the apps.
import { expect, test } from "bun:test";
import type { MailAppSource } from "../../src/connectors/connectors.ts";
import { MAIL_SEARCHES, parseGmail, parseOutlook, toKql, type AppMail } from "../../src/connectors/mail-apps.ts";
import type { McpCallContext, ToolResult } from "../../src/mcp/endpoint.ts";
import { searchEverywhereTools, type OwnTools } from "../../src/mcp/tools/search-everywhere.ts";

const ctx: McpCallContext = { chatId: "c1", timeZone: "America/New_York", turnId: "t1" };

const own = (places: Record<string, string> = {}): OwnTools => ({
  runOwn: async () => undefined,
  placeOf: async (_c, name) => places[name],
});

const mail = (n: number, subject = `Note ${n}`): AppMail => ({
  id: `m${n}`,
  from: "Ray <ray@example.com>",
  subject,
  date: `2026-12-${String(10 + n).padStart(2, "0")}T09:00:00.000Z`,
  snippet: "See you then",
});

/** A stand-in app account: answers searches from its mail, records what it was asked. */
function app(label: string, box: AppMail[], opts: { slow?: number } = {}) {
  const asked: string[] = [];
  const source: MailAppSource = {
    label,
    search: async (query, max) => {
      asked.push(`search ${query} ${max}`);
      if (opts.slow) await Bun.sleep(opts.slow);
      const words = query.toLowerCase().split(/\s+/);
      return box.filter((m) => words.every((w) => m.subject.toLowerCase().includes(w))).slice(0, max);
    },
    newest: async (days, max) => {
      asked.push(`newest ${days} ${max}`);
      return box.slice(0, max);
    },
  };
  return { source, asked };
}

const run = async (sources: MailAppSource[], query: string, places: Record<string, string> = {}, timeoutMs?: number, c = ctx) => {
  const [tool] = searchEverywhereTools(own(places), timeoutMs, () => sources);
  return tool!.handler(c, { query }) as Promise<ToolResult>;
};

test("a connected mail app is searched with the query: its hits as short lines under its name", async () => {
  const gmail = app("Gmail", [mail(1, "Boiler service on the 9th"), mail(2, "Lunch")]);
  const r = await run([gmail.source], "boiler service", { mail_search: "Gmail (find_tools)" });
  expect(gmail.asked).toEqual(["search boiler service 5"]);
  expect(r.text).toContain("## Gmail\n- 2026-12-11 04:00 from Ray <ray@example.com> “Boiler service on the 9th” — See you then (id m1)");
  expect(r.text).not.toContain("Lunch");
  expect(r.text).not.toMatch(/Not searched:[^\n]*Gmail/);
  expect(r.empty).toBeUndefined();
});

test("up to five hits per account, each line kept short", async () => {
  const long = "word ".repeat(200);
  const box = Array.from({ length: 8 }, (_, i) => ({ ...mail(i + 1, `Invoice ${i + 1}`), snippet: long }));
  const r = await run([app("Gmail", box).source], "invoice");
  const lines = r.text.split("\n").filter((l) => l.startsWith("- "));
  expect(lines.length).toBe(5);
  for (const l of lines) expect(l.length).toBeLessThan(400);
});

test("nothing matched: the account's newest inbox mail of the last 14 days, said as such", async () => {
  const outlook = app("Outlook", [mail(1, "Lunch"), mail(2, "Rent")]);
  const r = await run([outlook.source], "chimney");
  expect(outlook.asked).toEqual(["search chimney 5", "newest 14 5"]);
  expect(r.text).toContain("## Outlook: nothing matched; the newest inbox mail of the last 14 days\n- ");
  expect(r.text).toContain("“Lunch”");
  expect(r.text).toContain("Nothing matched in: Outlook");
});

test("every account of an app is searched, each under its own name", async () => {
  const one = app("Gmail (me@example.com)", [mail(1, "Boiler")]);
  const two = app("Gmail (work@example.com)", [mail(2, "Boiler parts")]);
  const r = await run([one.source, two.source], "boiler");
  expect(r.text).toContain("## Gmail (me@example.com)\n");
  expect(r.text).toContain("## Gmail (work@example.com)\n");
  expect(two.asked).toEqual(["search boiler 5"]);
});

test("an account whose reading asks or is off is only named, with why", async () => {
  const r = await run(
    [
      { label: "Gmail", why: "needs the person's OK to read it (a card when asked for directly)" },
      { label: "Outlook", why: "reading it is off (Settings → Connections → Outlook)" },
    ],
    "boiler",
  );
  expect(r.text).toContain("Gmail (needs the person's OK to read it");
  expect(r.text).toContain("Outlook (reading it is off");
  expect(r.text).toMatch(/^Not searched: /m);
});

test("an app that doesn't answer within the time a source has is named; the others still answer", async () => {
  const slow = app("Gmail", [mail(1, "Boiler")], { slow: 500 });
  const fast = app("Outlook", [mail(2, "Boiler")]);
  const started = Date.now();
  const r = await run([slow.source, fast.source], "boiler", {}, 100);
  expect(Date.now() - started).toBeLessThan(450);
  expect(r.text).toContain("Gmail (no answer within 0.1 s)");
  expect(r.text).toContain("## Outlook\n");
});

test("an app's failure is named with its reason; a failed newest read is named too", async () => {
  const r = await run(
    [
      {
        label: "Gmail",
        search: async () => Promise.reject(new Error("needs the person to sign in again (Settings → Connections → Gmail)")),
      },
      { label: "Outlook", search: async () => [], newest: async () => Promise.reject(new Error("rate limited")) },
    ],
    "boiler",
  );
  expect(r.text).toContain("Gmail (needs the person to sign in again");
  expect(r.text).toContain("Outlook's newest inbox mail (rate limited)");
  expect(r.text).toContain("Nothing matched in: Outlook");
});

test("an answer that can't be read is a failure, not nothing", async () => {
  const r = await run([{ label: "Gmail", search: async () => undefined }], "boiler");
  expect(r.text).toContain("Gmail (its answer couldn't be read)");
  expect(r.text).not.toContain("Nothing matched in: Gmail");
});

test("with mail apps searched, only their calendars are left to the apps' own tools", async () => {
  const r = await run([app("Gmail", []).source], "dentist", {
    mail_search: "mail_search, Gmail (find_tools)",
    calendar_list: "Google Calendar (find_tools)",
  });
  expect(r.text).toContain("the calendars in Google Calendar (connected apps: search them with their own tools, find_tools)");
  expect(r.text).not.toMatch(/Not searched:[^\n]*Gmail \(connected apps/);
});

test("no app is read in a run limited to some tools or in a background pass", async () => {
  let asked = 0;
  const source: MailAppSource = { label: "Gmail", search: async () => (asked++, []) };
  await run([source], "boiler", {}, undefined, { ...ctx, only: ["search_everywhere"] });
  await run([source], "boiler", {}, undefined, { ...ctx, krewbotTools: new Set(["search_everywhere"]) });
  expect(asked).toBe(0);
});

test("Gmail's results read tolerantly: camelCase, snake_case or headers; an unknown shape is unread", () => {
  expect(
    parseGmail({
      data: {
        messages: [
          { messageId: "a", threadId: "t", sender: "Ray", subject: "Hi", messageTimestamp: "2026-12-11T09:00:00Z", preview: { body: "x" } },
        ],
      },
    }),
  ).toEqual([{ id: "a", threadId: "t", from: "Ray", subject: "Hi", date: "2026-12-11T09:00:00.000Z", snippet: "x" }]);
  expect(
    parseGmail({
      messages: [
        {
          message_id: "b",
          payload: {
            headers: [
              { name: "From", value: "Ana" },
              { name: "Subject", value: "Yo" },
            ],
          },
        },
      ],
    }),
  ).toEqual([{ id: "b", from: "Ana", subject: "Yo", date: "" }]);
  expect(parseGmail({ messages: [{ internalDate: "1765443600000", subject: "S" }] })![0]!.date).toBe("2025-12-11T09:00:00.000Z");
  expect(parseGmail({ messages: [] })).toEqual([]);
  expect(parseGmail({ items: [] })).toBeUndefined();
  expect(parseGmail({ messages: [{ size: 3 }] })).toBeUndefined();
});

test("Outlook's results: a search's hits (mail in resource) or a message list (value)", () => {
  const resource = {
    id: "o1",
    conversationId: "c1",
    subject: "Boiler",
    from: { emailAddress: { name: "Ray", address: "ray@example.com" } },
    receivedDateTime: "2026-12-11T09:00:00Z",
  };
  expect(parseOutlook({ data: { value: [{ hitsContainers: [{ hits: [{ summary: "the boiler", resource }] }] }] } })).toEqual([
    { id: "o1", threadId: "c1", from: "Ray <ray@example.com>", subject: "Boiler", date: "2026-12-11T09:00:00.000Z", snippet: "the boiler" },
  ]);
  expect(parseOutlook({ value: [{ ...resource, bodyPreview: "Hello" }] })![0]!.snippet).toBe("Hello");
  expect(parseOutlook({ value: [{ hitsContainers: [{ total: 0 }] }] })).toEqual([]);
  expect(parseOutlook({ nothing: true })).toBeUndefined();
});

test("Outlook's search takes KQL: age operators as received dates, Gmail-only words left out", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  expect(toKql("from:ray boiler newer_than:7d in:inbox is:unread", now)).toBe("from:ray boiler received>=2026-12-18");
  expect(toKql("older_than:1m rent", now)).toBe("received<2026-11-25 rent");
  expect(toKql("boiler after:2026/12/01 before:2026/12/9", now)).toBe("boiler received>=2026-12-01 received<2026-12-09");
  // Nothing KQL can take: no search is sent, so the newest inbox mail comes instead.
  expect(MAIL_SEARCHES.outlook!.search("in:inbox is:unread", 5)).toBeUndefined();
  expect(MAIL_SEARCHES.outlook!.search("boiler", 5)).toEqual({ slug: "OUTLOOK_SEARCH_MESSAGES", args: { query: "boiler", size: 5 } });
  expect(MAIL_SEARCHES.outlook!.newest(14, 5, now)).toEqual({
    slug: "OUTLOOK_QUERY_EMAILS",
    args: { filter: "receivedDateTime ge 2026-12-11T12:00:00Z", folder: "inbox", top: 5, orderby: "receivedDateTime desc" },
  });
  expect(MAIL_SEARCHES.gmail!.newest(14, 5, now).args).toMatchObject({ query: "in:inbox after:2026/12/11", max_results: 5 });
});
