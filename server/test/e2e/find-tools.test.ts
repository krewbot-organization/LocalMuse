// An app with more than 50 tools keeps them behind find_tools, revealed per chat (design §15), end to
// end: a real MCP server with 62 tools, the real server and Claude engine; only the model is scripted.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { until } from "../support/wait.ts";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let bulky: FakeConnector;
let side = "";
beforeAll(async () => {
  // The original layout: the model calls the apps' tools by name (on the stable context, through run_tool:
  // stable-context.test.ts).
  t = await startTestServer({ stableContext: false });
  bulky = startFakeConnector({ auth: false, bulk: 60 });
  const { connector } = await t.host.call("connectors.add", { url: bulky.url, name: "Bulky" });
  expect(connector.tools.length).toBe(62);
  // Its writes would ask; these tests are about what the model sees, not approvals.
  for (const name of ["send_invoice", "update_widget_3"])
    await t.host.call("connectors.setToolAllowed", { id: connector.id, tool: name, allowed: true });
  side = (await t.host.call("chats.create", { title: "Elsewhere" })).chat.id;
}, 60_000);
afterAll(async () => {
  await t?.stop();
  bulky?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });
const names = (body: any) => ((body.tools ?? []) as Array<{ name: string }>).map((x) => x.name);
const lastOffered = () => names(t.fake.mainRequests.at(-1)!.body);
const quietTurn = async (chatId: string) => {
  t.fake.enqueue({ text: "ok" });
  await t.ask(chatId, "anything new?");
  return lastOffered();
};

describe("find_tools", () => {
  test("a big app's tools aren't listed; find_tools reveals matches in this chat, usable at once", async () => {
    t.fake.enqueue(
      (req) => {
        const offered = names(req.body);
        expect(offered).toContain("mcp__krewbot__find_tools");
        expect(offered).toContain("mcp__krewbot__run_tool");
        expect(offered.filter((n) => n.startsWith("mcp__krewbot__bulky__"))).toEqual([]);
        return { tools: [tool("find_tools", { query: "send an invoice" })] };
      },
      (req) => {
        expect(req.toolResults[0]!.text).toContain("bulky__send_invoice");
        expect(req.toolResults[0]!.text).not.toContain("bulky__create_issue"); // "an" isn't a search word
        expect(req.toolResults[0]!.text).toContain('"amount"');
        // The same turn: run_tool works whether or not the engine has refreshed its list yet.
        return { tools: [tool("run_tool", { name: "bulky__send_invoice", input: { amount: 12 } })] };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const reply = await t.ask(t.mainChatId, "invoice ACME for 12");
    expect(textOf(reply)).toContain("send_invoice done");
    expect(bulky.calls.at(-1)).toMatchObject({ tool: "send_invoice", args: { amount: 12 } });

    // Next turn it's listed by name in this chat, and called directly.
    t.fake.enqueue(
      (req) => {
        expect(names(req.body)).toContain("mcp__krewbot__bulky__send_invoice");
        return { tools: [tool("bulky__send_invoice", { amount: 3 })] };
      },
      { text: "sent" },
    );
    await t.ask(t.mainChatId, "and BETA for 3");
    expect(bulky.calls.at(-1)).toMatchObject({ tool: "send_invoice", args: { amount: 3 } });
  }, 90_000);

  test("revealed tools belong to the chat: another chat doesn't see them", async () => {
    expect((await quietTurn(side)).filter((n) => n.includes("bulky__"))).toEqual([]);
  }, 60_000);

  test("unused for 5 of the user's turns, a revealed tool is hidden again; using it keeps it", async () => {
    const listed = () => t.app.services.mcp.revealedIn(t.mainChatId);
    // Used in the last turn above; four quiet turns keep it, the fifth hides it.
    for (let i = 0; i < 4; i++) {
      await quietTurn(t.mainChatId);
      expect(listed()).toEqual(["bulky__send_invoice"]);
    }
    await quietTurn(t.mainChatId);
    expect(listed()).toEqual([]);
    // (Claude Code keeps sending a tool its resumed session already used; a call to it reveals it again.)
  }, 180_000);

  test("a schedule remembers the hidden tools its runs used, and has them at its next run", async () => {
    const chat = (await t.host.call("chats.create", { title: "Weekly" })).chat.id;
    const s = t.app.services.schedules.create({
      kind: "task",
      title: "Weekly widgets",
      prompt: "Update widget 9",
      chatId: chat,
      timeZone: "UTC",
      when: { at: "2030-01-01T09:00" },
    });
    // The run ends once the chat's agent has passed its result on: its alert carries it.
    const run = async (reply: string) => {
      t.fake.fallback = (req) => ({ text: req.lastUser.includes(reply) ? `Passed on: ${reply}` : "Done." });
      const ended = t.host.waitFor((e) => e.type === "alert" && e.title === "Weekly widgets" && e.body === `Passed on: ${reply}`, 60_000);
      await t.host.call("schedules.runNow", { id: s.id });
      await ended;
    };
    // Each run is a worker session of its own, with its own chat.
    const latestRun = async () =>
      (await t.host.call("workers.list", {})).workers.filter((w) => w.scheduleId === s.id).sort((x, y) => y.startedAt - x.startedAt)[0]!.id;
    t.fake.enqueueWorker(
      { tools: [tool("find_tools", { query: "widget 9" })] },
      { tools: [tool("run_tool", { name: "bulky__update_widget_9", input: {} })] },
      { text: "run 1" },
    );
    await run("run 1");
    expect(bulky.calls.at(-1)).toMatchObject({ tool: "update_widget_9" });
    const first = await latestRun();
    expect(t.app.services.mcp.revealedIn(first)).toContain("bulky__update_widget_9");

    // The next run's session has it from the start.
    t.fake.enqueueWorker({ text: "run 2" });
    await run("run 2");
    const second = await latestRun();
    expect(second).not.toBe(first);
    expect(t.app.services.mcp.revealedIn(second)).toEqual(["bulky__update_widget_9"]);

    // Deleting a schedule after a tool call must still let the worker finish without saving tools to a deleted row.
    t.fake.enqueueWorker({ tools: [tool("run_tool", { name: "bulky__update_widget_9", input: {} })] }, () => {
      t.app.services.schedules.delete(s.id);
      return { text: "last run" };
    });
    await t.host.call("schedules.runNow", { id: s.id });
    await until("the deleted schedule's worker to finish", () =>
      t.app.services.chats.workers().some((w) => w.scheduleId === s.id && w.id !== first && w.id !== second && w.state === "done"),
    );
  }, 120_000);

  test("calling a hidden tool by name reveals it there (the gate still applies)", async () => {
    t.fake.enqueue({ tools: [tool("run_tool", { name: "bulky__update_widget_3", input: {} })] }, { text: "done" });
    await t.ask(side, "update widget 3");
    expect(bulky.calls.at(-1)).toMatchObject({ tool: "update_widget_3" });
    expect(t.app.services.mcp.revealedIn(side)).toContain("bulky__update_widget_3");
    // A tool that isn't there is said plainly.
    t.fake.enqueue({ tools: [tool("run_tool", { name: "bulky__nope", input: {} })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(side, "do the nope"))).toContain("There's no tool named bulky__nope");
  }, 90_000);
});
