// The times and days the model reads are the user's, with their offset: shown in UTC, an evening message read as the
// next day's. A time copied from one tool into another is still accepted.
import { afterAll, expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { Ideas } from "../../src/ideas/ideas.ts";
import type { Library } from "../../src/library/library.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { McpCallContext, McpTool } from "../../src/mcp/endpoint.ts";
import { attachmentTools } from "../../src/mcp/tools/attachments.ts";
import { chatSearchTools } from "../../src/mcp/tools/chat-search.ts";
import { ideasText } from "../../src/mcp/tools/ideas.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { memoryTools } from "../../src/mcp/tools/memory.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { trackingTools } from "../../src/mcp/tools/tracking.ts";
import { vaultTools } from "../../src/mcp/tools/vault.ts";
import { readRun } from "../../src/mcp/tools/workers.ts";
import { NightPass } from "../../src/memory/night.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { buildSeed } from "../../src/turns/seed.ts";

const TZ = "America/New_York";
/** Late on 14 January there, 15 January in UTC. */
const LATE = Date.parse("2027-01-15T03:30:00Z");
/** 01:30 twice, an hour apart: the clocks go back there on 7 November. */
const BACK = [Date.parse("2027-11-07T05:30:00Z"), Date.parse("2027-11-07T06:30:00Z")];

const fake = <T>(o: object) => o as unknown as T;
const run = async (tools: unknown[], name: string, args: object = {}) =>
  (await (tools as McpTool[]).find((t) => t.name === name)!.handler(fake<McpCallContext>({ chatId: "c", timeZone: TZ }), args as never))
    .text;
const message = (id: string, createdAt: number) => ({ id, author: "user", createdAt, parts: [{ type: "text", text: id }] });
const messages = [message("late", LATE), message("first", BACK[0]!), message("second", BACK[1]!)];

const zone = process.env.TZ;
afterAll(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

test("chats: search_chats, read_chat and what a new session is told", async () => {
  const chats = fake<ChatStore>({
    search: () => messages.map((m) => ({ messageId: m.id, createdAt: m.createdAt, chatTitle: "Main", snippet: "x" })),
    around: () => ({ chat: { title: "Main" }, messages }),
    engineSession: () => undefined,
    latestCheckpoint: () => undefined,
    messagesBetween: () => messages,
  });
  const read = [await run(chatSearchTools(chats), "search_chats", { query: "x" }), await run(chatSearchTools(chats), "read_chat", {})];
  for (const text of [...read, buildSeed(chats, "c", "opencode", "zzzz", TZ)!]) {
    expect(text).toContain("2027-01-14T22:30-05:00");
    expect(text).toContain("2027-11-07T01:30-04:00");
    expect(text).toContain("2027-11-07T01:30-05:00");
  }
});

test("workers and attachments", async () => {
  const worker = { id: "w", title: "Seeds", state: "done", startedAt: LATE };
  const text = readRun(fake<ChatStore>({ worker: () => worker, listMessages: () => ({ messages }) }), "w", 0, TZ);
  expect(text).toContain("started 2027-01-14T22:30-05:00");
  expect(text).toContain("brief 2027-11-07T01:30-05:00: second");
  expect(text).not.toContain("UTC");
  const library = fake<Library>({
    list: () => [{ id: "att:1", source: "attachment", name: "a.pdf", kind: "file", size: 1, modifiedAt: LATE }],
  });
  const list = attachmentTools(library, fake<Approvals>({}), fake({}));
  expect(await run(list, "attachments_list")).toBe("- [1] a.pdf, file, 1 KB, sent 2027-01-14T22:30-05:00");
});

test("days: To-do, vault and ideas; an idea's last day is the one it was given", async () => {
  const item = { id: "t", title: "Bins", status: "x", state: "open", snoozedUntil: LATE };
  expect(await run(trackingTools(fake({ openItems: () => [item], shownId: (id: string) => id })), "list_tracking")).toContain(
    "snoozed until 2027-01-14",
  );
  const entry = { name: "key", kind: "secret", lastUsedAt: LATE };
  expect(await run(vaultTools(fake({ list: () => [entry] }), fake({})), "vault_list")).toContain("last used 2027-01-14");
  for (const tz of [TZ, "Asia/Tokyo"]) {
    const live = [
      { id: "i", emoji: "🌱", title: "x", state: "new", createdAt: LATE, expiresAt: localToInstant("2027-02-10T23:59", tz) + 60_000 },
    ];
    const text = ideasText(fake<Ideas>({ live: () => live, past: () => [], catalogActed: () => [] }), tz);
    expect(text).toContain(`made ${tz === TZ ? "2027-01-14" : "2027-01-15"}, expires 2027-02-10`);
  }
});

test("memory: a fact's day is the user's; its last day is the one it was given, wherever the server is", async () => {
  for (const server of ["UTC", TZ, "Asia/Tokyo"]) {
    process.env.TZ = server;
    // As the after-chat pass keeps it: the end of that day where the server is.
    const fact = {
      id: "f",
      at: LATE,
      status: "active",
      type: "fact",
      text: "x",
      page: "MEMORY.md",
      valid_until: Date.parse("2027-01-20T23:59:59"),
    };
    const facts = { search: () => [fact], get: () => undefined };
    const text = await run(
      memoryTools(fake(facts), fake({}), fake({}), fake({}), () => {}),
      "memory_search",
      { query: "x" },
    );
    expect(text).toContain("MEMORY.md, 2027-01-14 · until 2027-01-20");
    const night = new NightPass(fake({ db: openDatabase(":memory:"), wiki: { read: () => "" }, now: () => LATE, timeZone: () => TZ }));
    const prompt = fake<{ prompt(...a: unknown[]): string }>(night).prompt([fact], [], [], new Map());
    expect(prompt).toContain("Today is 2027-01-14.");
    expect(prompt).toContain("[2027-01-14, fact, MEMORY.md, until 2027-01-20]");
  }
});

test("a time copied into another tool: a reminder's is the user's local time, a Mac's has the seconds its app needs", async () => {
  const made: string[] = [];
  const schedules = {
    create: (s: { when: { at: string } }) => (made.push(s.when.at), { id: "s", kind: "reminder", title: "x", timeZone: TZ, ...s }),
    announce: () => {},
    isWatch: () => false,
    get: () => ({ when: {} }),
  };
  for (const at of ["2027-01-14T22:30-05:00", "2027-01-15T03:30:00Z", "2027-01-14T22:30"])
    await run(scheduleTools(fake(schedules)), "create_schedule", { kind: "reminder", title: "x", at }).catch(() => {});
  expect(made).toEqual(["2027-01-14T22:30", "2027-01-14T22:30", "2027-01-14T22:30"]);

  const sent: Record<string, unknown>[] = [];
  const mac = new MacBridge(1000);
  mac.register("m", ["mac_calendar_events"], (e) => {
    if (e.type !== "mac.call") return;
    sent.push(e.args);
    mac.result("m", e.callId, { text: "[]" });
  });
  const range = { from: "2027-01-14T22:30-05:00", to: "2027-01-15T22:30:00-05:00" };
  const connections = {
    refusal: () => undefined,
    permission: () => "allow",
    usable: () => true,
    gate: (...a: unknown[]) => (a.at(-1) as () => unknown)(),
  };
  await run(
    macTools(mac, fake({}), fake({ askerOf: () => "" }), fake(connections), fake({ state: async () => "granted" })),
    "mac_calendar_events",
    range,
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ from: "2027-01-14T22:30:00-05:00", to: "2027-01-15T22:30:00-05:00" });
});
