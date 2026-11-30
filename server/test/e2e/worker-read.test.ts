// The chat's agent seeing what its workers and scheduled runs did (workers D43): workers_list, then worker_read
// with every tool call's input, output and status, paged on long runs.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { RUN_PAGE_CHARS, workerTools } from "../../src/mcp/tools/workers.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("workers_list and worker_read show a run in full: brief, tool calls with input and output, errors; paged", async () => {
  const chats = t.app.services.chats;
  const { chat } = await t.host.call("chats.create", { title: "Resy" });
  const w = chats.createWorker(chat.id, "Resy watch");
  chats.addMessage(w.id, "user", [{ type: "text", text: "Check Resy for a table for two." }]);
  const long = "x".repeat(4000);
  chats.addMessage(
    w.id,
    "agent",
    [
      {
        type: "tool",
        toolCallId: "c1",
        name: "Run a command",
        rawName: "shell",
        status: "done",
        summary: "",
        input: '{"command":"node sweep.mjs"}',
        output: "TimeoutError: goto: Timeout 12000ms exceeded.",
      },
      {
        type: "tool",
        toolCallId: "c2",
        name: "Click",
        rawName: "krewbot_browser_click",
        status: "error",
        summary: "",
        input: '{"ref":"e524"}',
        output: "Element e524 is covered",
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        type: "tool" as const,
        toolCallId: `l${i}`,
        name: "Read",
        rawName: "read",
        status: "done" as const,
        summary: "",
        input: "{}",
        output: long,
      })),
      { type: "text", text: "Partial check." },
    ],
    "error",
  );
  chats.endWorker(w.id);
  const tools = workerTools(chats, () => t.app.services.turns);
  const call = (name: string, args: object, chatId = chat.id) =>
    (tools.find((x) => x.name === name)!.handler as (ctx: object, a: object) => { text: string; isError?: boolean })({ chatId }, args);

  expect(call("workers_list", {}).text).toMatch(new RegExp(`\\[${w.id}\\] "Resy watch": \\w+, started`));
  expect(call("workers_list", {}, chats.mainChatId()).text).toBe("No workers in this chat in the last day.");
  expect(call("workers_list", { all: true }, chats.mainChatId()).text).toContain(w.id);

  const page = call("worker_read", { worker: w.id }).text;
  expect(page).toContain("brief");
  expect(page).toContain("Check Resy for a table for two.");
  expect(page).toContain(
    'tool shell (done)\n  input: {"command":"node sweep.mjs"}\n  output: TimeoutError: goto: Timeout 12000ms exceeded.',
  );
  expect(page).toContain("tool krewbot_browser_click (error)");
  expect(page).toContain("Element e524 is covered");
  expect(page.length).toBeLessThan(RUN_PAGE_CHARS + 1_000);
  const next = Number(/More: worker_read with from (\d+)\./.exec(page)![1]);
  const rest = call("worker_read", { worker: w.id, from: next }).text;
  expect(rest).toContain("Partial check.");
  expect(rest).not.toContain("More:");
  expect(call("worker_read", { worker: chat.id }).isError).toBe(true);
});
