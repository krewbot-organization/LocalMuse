import { expect, test } from "bun:test";
import type { McpCallContext, ToolResult } from "../../src/mcp/endpoint.ts";
import { contactWord, searchEverywhereTools, type OwnTools } from "../../src/mcp/tools/search-everywhere.ts";
import { keyWord } from "../../src/search/search-words.ts";

const ctx: McpCallContext = { chatId: "c1", timeZone: "America/New_York", turnId: "t1" };

/** Our tools as search_everywhere sees them: each answers by name, or isn't there (undefined). */
function fake(
  answers: Record<string, (args: Record<string, unknown>) => ToolResult | Promise<ToolResult> | undefined>,
  places: Record<string, string> = {},
) {
  const calls: { name: string; args: Record<string, unknown>; quiet?: boolean }[] = [];
  const own: OwnTools = {
    runOwn: async (c, name, args) => {
      calls.push({ name, args, quiet: c.quiet });
      return answers[name]?.(args);
    },
    placeOf: async (_c, name) => places[name],
  };
  return { own, calls };
}

const run = async (own: OwnTools, query: string, timeoutMs?: number) => {
  const [tool] = searchEverywhereTools(own, timeoutMs);
  return tool!.handler(ctx, { query }) as Promise<ToolResult>;
};

test("every source is asked at once; hits name their source; nothing found and not connected are said", async () => {
  const { own, calls } = fake({
    mail_search: (a) =>
      a.query === "boiler service" ? { text: "- [Inbox] Dec 2 from Ray: Boiler service on the 9th" } : { text: "No matching email." },
    mac_notes_search: () => ({ text: "No notes match “boiler”." }),
    memory_search: () => ({ text: "No facts match.", empty: true }),
    search_chats: () => ({ text: "No matches.", empty: true }),
    mac_messages_search: () => ({ text: "Messages is off. Ask the user to turn it on with mac_request_access.", isError: true }),
  });
  const r = await run(own, "boiler service");
  expect(r.text).toContain("## Mail\n- [Inbox] Dec 2 from Ray: Boiler service on the 9th");
  expect(r.text).toContain("Nothing matched in: Notes, Memory, Past chats.");
  expect(r.text).toContain("Not searched: Messages (Messages is off.");
  expect(r.text).toContain("Not connected here: Contacts, Calendar, Apple Calendar.");
  expect(r.empty).toBeUndefined();
  // The Mac's apps match words as written: they get the key word. Each read asks nothing.
  expect(calls.find((c) => c.name === "mac_notes_search")!.args.query).toBe("service");
  expect(calls.every((c) => c.quiet === undefined)).toBe(true); // runOwn sets quiet itself
});

test("no mail or text matches: the newest come instead, marked as such", async () => {
  const { own } = fake({
    mail_search: (a) =>
      String(a.query).includes("newer_than:14d")
        ? { text: "- [Inbox] Dec 20 from Ana: The roofer comes Thursday" }
        : { text: "No matching email." },
    mac_messages_search: (a) => (a.query ? { text: "No messages found." } : { text: "- Dec 21 Ana: ladder is in the garage" }),
  });
  const r = await run(own, "roof repair");
  expect(r.text).toContain("## Mail: nothing matched; the newest inbox mail of the last 14 days\n- [Inbox] Dec 20 from Ana");
  expect(r.text).toContain("## Messages: nothing matched; the newest texts\n- Dec 21 Ana");
  expect(r.text).toContain("Nothing matched in: Mail, Messages.");
});

test("a source that doesn't answer in time is named; the others come back", async () => {
  const { own } = fake({
    mail_search: () => new Promise<ToolResult>(() => {}),
    memory_search: () => ({ text: "- [active] Dentist is Dr. Lee" }),
  });
  const r = await run(own, "dentist", 50);
  expect(r.text).toContain("## Memory\n- [active] Dentist is Dr. Lee");
  expect(r.text).toContain("Not searched: Mail (no answer within 0.05 s)");
});

test("a read that needs the person's OK isn't asked: it's named", async () => {
  const { own } = fake({
    calendar_list: () => ({ text: "needs the person's OK to read it (a card when asked for directly)", isError: true }),
  });
  const r = await run(own, "dentist");
  expect(r.text).toContain("Not searched: Calendar (needs the person's OK");
  expect(r.empty).toBeUndefined();
});

test("mail and calendars connected as apps are named as searched elsewhere", async () => {
  const { own } = fake({}, { mail_search: "mail_search, Gmail (find_tools)", calendar_list: "Google Calendar (find_tools)" });
  const r = await run(own, "dentist");
  expect(r.text).toContain("Not searched: Gmail, Google Calendar (connected apps: search them with their own tools, find_tools).");
});

test("the key word is the longest that isn't filler", () => {
  expect(keyWord("the email about roof repair")).toBe("repair");
  expect(keyWord("dentist")).toBe("dentist");
});

test("Contacts is searched for the person's name: a number asked for finds the card, an old one marked", async () => {
  const { own, calls } = fake({
    mac_contacts_search: (a) =>
      a.query === "Priya"
        ? { text: "Priya Nair · +1 555 0142 · +1 555 0199 (old) · id: ABC:ABPerson\n(Ran on Studio.)" }
        : { text: `No contacts match “${String(a.query)}”.` },
  });
  const r = await run(own, "Priya's phone number");
  expect(calls.find((c) => c.name === "mac_contacts_search")!.args.query).toBe("Priya");
  expect(r.text).toContain("## Contacts\nPriya Nair · +1 555 0142 · +1 555 0199 (old) · id: ABC:ABPerson");
  expect(r.text).not.toContain("(Ran on");

  const none = await run(fake({ mac_contacts_search: () => ({ text: "No contacts match “Tomas”." }) }).own, "Tomas address");
  expect(none.text).toContain("Nothing matched in: Contacts.");
});

test("the word Contacts gets: the name, without detail or question words, a possessive or punctuation", () => {
  expect(contactWord("Priya's phone number")).toBe("Priya");
  expect(contactWord("What's the number for Priya?")).toBe("Priya");
  expect(contactWord("Ana's work phone")).toBe("Ana");
  expect(contactWord("where does Ana live")).toBe("Ana");
  expect(contactWord("what's Jo's number")).toBe("Jo");
  expect(contactWord("Marco Rossi email")).toBe("Marco Rossi");
  expect(contactWord("ana's home address")).toBe("ana");
  expect(contactWord("dentist address")).toBe("dentist");
  expect(contactWord("Show me Ana's number")).toBe("Ana");
  expect(contactWord("Can you get Ana's number?")).toBe("Ana");
  expect(contactWord("I need Ana's number")).toBe("Ana");
  expect(contactWord("Do you have Priya's email")).toBe("Priya");
  expect(contactWord("Bring up Marco Rossi")).toBe("Marco Rossi");
});
