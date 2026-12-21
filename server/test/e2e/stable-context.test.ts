// The stable context (settings.json model.stableContext) on the Claude engine: the memory message the model proxy adds
// to a chat's own requests only, a snapshot taken again once the provider's cache is gone anyway, and a forget that
// reaches every snapshot.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { MEMORY } from "../../src/memory/wiki.ts";
import { MEMORY_HEADING, SUMMARY_NOTE } from "../../src/runtime/stable-request.ts";
import { startFakeConnector } from "../support/fake-connector.ts";
import { until } from "../support/wait.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  // No setting: it's on by default, on a cloud provider too.
  t = await startTestServer();
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
}, 30_000);
afterAll(() => t?.stop(), 30_000);

const chats = () => t.app.services.chats.workers();
const wiki = () => t.app.services.wiki;
const addLine = (line: string) => wiki().write(MEMORY, `${wiki().read(MEMORY)}${line}\n`, "test");
/** The last request of a chat's turn: its memory message, and the message it ends with. */
const last = () => {
  const body = t.fake.mainRequests.at(-1)!.body as { system: unknown; messages: Array<{ content: unknown }> };
  return { body, memory: JSON.stringify(body.messages[0]!.content), end: JSON.stringify(body.messages.at(-1)!.content) };
};
const ask = async (chatId: string, text: string) => {
  t.fake.enqueue({ text: "Ok." });
  const m = await t.ask(chatId, text);
  if (!t.fake.mainRequests.length) throw new Error(`no request: ${JSON.stringify(m)}`);
  return last();
};

test("a chat's own requests carry its memory; Claude Code's side requests in its process (other instructions) don't", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Side" });
  const own = await ask(chat.id, "hello");
  expect(own.memory).toContain(MEMORY_HEADING);
  const { baseUrl, token } = t.app.services.modelAccess.endpoint();
  const side = async (system: unknown, messages: unknown[] = [{ role: "user", content: "hi" }]) => {
    await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json", "anthropic-version": "2023-06-01", "x-krewbot-chat": chat.id },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 10,
        system,
        tools: [{ name: "t", description: "d", input_schema: { type: "object" } }],
        messages,
      }),
    });
    return last().body.messages;
  };
  expect(await side("KrewBot: summarize this conversation")).toHaveLength(1);
  expect(await side(own.body.system)).toHaveLength(2);
  // Claude Code's compaction (the chat's own instructions, its summary prompt last): it starts as the turns do (memory
  // message included, so their cache is read) and the summary note comes at its end.
  const prompt = "Your task is to create a detailed summary of the conversation so far, paying close attention to…";
  const summary = await side(own.body.system, [
    { role: "user", content: "hi" },
    { role: "user", content: prompt },
  ]);
  expect(JSON.stringify(summary[0])).toContain(MEMORY_HEADING);
  expect(summary.at(-1)!.content).toBe(`${prompt}\n\n${SUMMARY_NOTE}`);
  expect(JSON.stringify(await side(own.body.system))).not.toContain(SUMMARY_NOTE);
}, 60_000);

test("idle past the engine's cache life (1 hour on the Claude engine), a chat's snapshot is taken again; within it, a change comes as a note", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Idle" });
  await ask(chat.id, "hello");
  await addLine("- Moved to Rome");
  const soon = await ask(chat.id, "anything new?");
  expect(soon.memory).not.toContain("Rome");
  expect(soon.end).toContain("Moved to Rome");
  await addLine("- Likes tea");
  const idleFor = (ms: number) =>
    t.app.services.db.query("UPDATE chat_context SET updated_at = updated_at - ? WHERE chat_id = ?").run(ms, chat.id);
  // The Claude engine asks for the 1-hour cache: 6 minutes idle, the cache is still warm and the snapshot stays.
  idleFor(6 * 60_000);
  const warm = await ask(chat.id, "still there?");
  expect(warm.memory).not.toContain("Likes tea");
  expect(warm.end).toContain("Likes tea");
  idleFor(61 * 60_000);
  const later = await ask(chat.id, "and now?");
  expect(later.memory).toContain("Likes tea");
  expect(later.end).not.toContain("Memory updated");
}, 60_000);

test("after a forget, no chat's next request holds the forgotten words, not even as a removed line", async () => {
  await addLine("- Sees Dr Zorbel for the knee");
  const { chat } = await t.host.call("chats.create", { title: "Other" });
  expect((await ask(chat.id, "hello")).memory).toContain("Zorbel");

  const forget = { name: "mcp__krewbot__memory_forget", input: { subject: "zorbel" } };
  t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
  const reply = textOf(await t.ask(t.mainChatId, "forget that doctor"));
  const id = Number(reply.match(/#(\d+)/)![1]);
  t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
  const done = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Forgotten"),
    60_000,
  );
  await t.host.call("approvals.decide", { id, decision: "approve" });
  await done;

  expect(JSON.stringify((await ask(chat.id, "what's next?")).body.messages).toLowerCase()).not.toContain("zorbel");
}, 90_000);

test("a connected app on a cloud model: found with find_tools, run with run_tool; one set to Ask still asks", async () => {
  const remote = startFakeConnector();
  try {
    const added = await t.host.call("connectors.add", { url: remote.url, name: "Tracker" });
    const back = (await fetch(added.authUrl!, { redirect: "manual" })).headers.get("location")!;
    await t.host.call("connectors.completeSignIn", { callbackUrl: back });
    const { chat } = await t.host.call("chats.create", { title: "Apps" });
    const call = (name: string, input: Record<string, unknown>) => ({ tools: [{ name: `mcp__krewbot__${name}`, input }] });
    const run = (name: string, input: Record<string, unknown>) => call("run_tool", { name, input });
    let found = "";
    t.fake.enqueue(
      call("find_tools", { query: "tracker list issues" }),
      (req) => ((found = req.toolResults[0]!.text), run("tracker__list_issues", { query: "open" })),
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    expect(textOf(await t.ask(chat.id, "my open issues"))).toContain("ENG-1 Fix the gripper");
    expect(found).toContain("tracker__list_issues");
    const listed = (t.fake.mainRequests.at(-1)!.body.tools as Array<{ name: string }>).map((x) => x.name);
    expect(listed).toContain("mcp__krewbot__run_tool");
    expect(listed).not.toContain("mcp__krewbot__tracker__list_issues");

    await t.host.call("connectors.setPermission", { id: added.connector.id, tool: "create_issue", permission: "ask" });
    const calls = remote.calls.length;
    t.fake.enqueue(run("tracker__create_issue", { title: "Order grippers" }), (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(chat.id, "file one"))).toMatch(/approval|queued/i);
    expect(remote.calls).toHaveLength(calls);
  } finally {
    remote.stop();
  }
}, 90_000);

test("a worker that starts before its chat ever ran keeps its layout once the chat runs", async () => {
  const { chats, turns } = t.app.services;
  const { chat } = await t.host.call("chats.create", { title: "Unstarted" });
  const w = chats.createWorker(chat.id, "Early", { waiting: true });
  chats.addMessage(w.id, "system", [{ type: "text", text: "Compare two lamps" }]);
  const at = t.fake.workerRequests.length;
  t.fake.enqueueWorker({ text: "Compared." });
  turns.fillSlots();
  await until("the worker's request", () => t.fake.workerRequests.length > at);
  const first = t.fake.workerRequests[at]!.body as { system: unknown; messages: unknown[] };
  expect(JSON.stringify(first.messages)).toContain(MEMORY_HEADING);
  expect(JSON.stringify(first.system)).not.toContain("You are a KrewBot worker: you run");
  await until("its end", () => !!chats.worker(w.id).endedAt);
  await turns.idle(chat.id);
  // The chat has run now (it took the result): still on the stable context, and so is its worker.
  expect((await ask(chat.id, "thanks")).memory).toContain(MEMORY_HEADING);
  t.fake.enqueueWorker({ text: "Compared again." });
  const again = t.fake.workerRequests.length;
  const w2 = chats.createWorker(chat.id, "Later", { waiting: true });
  chats.addMessage(w2.id, "system", [{ type: "text", text: "Compare two more" }]);
  turns.fillSlots();
  await until("the next worker's request", () => t.fake.workerRequests.length > again);
  expect(JSON.stringify(t.fake.workerRequests[again]!.body.messages)).toContain(MEMORY_HEADING);
  await until("its end", () => !!chats.worker(w2.id).endedAt);
  await turns.idle(chat.id);
}, 60_000);

test("Start fresh while a scheduled task runs: the task keeps its memory message", async () => {
  const { schedules } = t.app.services;
  await ask(t.mainChatId, "hello");
  const s = schedules.create({
    kind: "task",
    title: "Job",
    prompt: "Do the job",
    chatId: t.mainChatId,
    timeZone: "America/New_York",
    when: { cron: "0 0 1 1 *" },
  });
  const at = t.fake.workerRequests.length;
  t.fake.enqueueWorker({ tools: [{ name: "Bash", input: { command: "sleep 3; echo hi", description: "Wait" } }] }, { text: "Done." });
  void schedules.runNow(s.id);
  await until("the run's first request", () => t.fake.workerRequests.length > at);
  await t.host.call("chats.startFresh", {});
  await until("its next request", () => t.fake.workerRequests.length > at + 1);
  expect(t.fake.workerRequests.slice(at).map((r) => JSON.stringify(r.body.messages).includes(MEMORY_HEADING))).toEqual([true, true]);
  await until("its end", () => chats().every((w) => w.scheduleId !== s.id || !!w.endedAt));
  schedules.delete(s.id);
}, 60_000);

test("a reminder that fired since the chat's last turn, or during it: the agent reads it with the person's next message, once", async () => {
  const { schedules, turns } = t.app.services;
  const { chat } = await t.host.call("chats.create", { title: "Reminded" });
  await ask(chat.id, "hello");
  const clock = schedules as unknown as { now: () => number };
  const real = clock.now;
  const fire = async (title: string, times = 1) => {
    const s = schedules.create({ kind: "reminder", title, chatId: chat.id, timeZone: "America/New_York", when: { cron: "0 * * * *" } });
    for (let i = 0; i < times; i++) {
      const due = schedules.get(s.id).nextRunAt!;
      clock.now = () => due;
      await schedules.tick();
    }
    clock.now = real;
    schedules.delete(s.id);
  };
  // Hourly in an idle chat: only the latest one.
  await fire("Drink water", 5);
  await fire("Call the dentist");
  const { end } = await ask(chat.id, "snooze that");
  expect(end).toContain("Reminder: Call the dentist");
  expect(end.split("Reminder: Drink water")).toHaveLength(2);
  expect((await ask(chat.id, "thanks")).end).not.toContain("Reminder: ");

  t.fake.enqueue({ text: "a long reply in several parts", chunkDelayMs: 300 });
  const at = t.fake.mainRequests.length;
  await t.host.call("messages.send", { chatId: chat.id, text: "long one" });
  await until("the reply under way", () => t.fake.mainRequests.length > at);
  await fire("Take the bins out");
  expect(turns.isBusy(chat.id)).toBe(true);
  await turns.idle(chat.id);
  const next = (await ask(chat.id, "snooze that too")).end;
  expect(next).toContain("Reminder: Take the bins out");
  expect(next).not.toContain("long reply");
  expect((await ask(chat.id, "thanks again")).end).not.toContain("Reminder: ");

  /** How many of the chat's requests' last messages tell of the reminder, from the `n`th on. */
  const tells = (n: number, title: string) => t.fake.mainRequests.slice(n).filter((r) => r.lastUser.includes(`Reminder: ${title}`));
  // Behind a message that was already queued: that message's turn is told.
  t.fake.enqueue({ text: "a long reply in several parts", chunkDelayMs: 300 }, { text: "Ok." });
  let from = t.fake.mainRequests.length;
  await t.host.call("messages.send", { chatId: chat.id, text: "first" });
  await until("the reply under way", () => t.fake.mainRequests.length > from);
  await t.host.call("messages.send", { chatId: chat.id, text: "second" });
  await fire("Feed the cat");
  await turns.idle(chat.id);
  await ask(chat.id, "snooze that");
  expect(tells(from, "Feed the cat")).toHaveLength(1);

  // While a worker runs, whose result the agent then answers: the person's next message carries it.
  from = t.fake.mainRequests.length;
  t.fake.enqueueWorker({ text: "a count in several parts", chunkDelayMs: 500 });
  t.fake.enqueue(
    { tools: [{ name: "Agent", input: { subagent_type: "worker", description: "Count", prompt: "Count.", run_in_background: true } }] },
    { text: "Counting." },
    { text: "Counted." },
  );
  await t.ask(chat.id, "count in the background");
  await fire("Turn the oven off");
  expect(chats().some((w) => w.chatId === chat.id && w.state === "running")).toBe(true);
  await until("the result answered", () => t.fake.mainRequests.length >= from + 3);
  await turns.idle(chat.id);
  expect((await ask(chat.id, "snooze that")).end).toContain("Reminder: Turn the oven off");
  expect(tells(from, "Turn the oven off")).toHaveLength(1);
}, 90_000);

test("an alpha feature's tools are listed only while it's on: off, a chat's start says nothing of it", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Friends" });
  const friends = async () => {
    const { body } = await ask(chat.id, "hello");
    return (body as unknown as { tools: Array<{ name: string }> }).tools.map((x) => x.name).filter((n) => n.includes("friend_"));
  };
  expect(await friends()).toEqual([]);
  t.app.services.settings.file.update((d) => void (d.alpha = { friends: true }));
  expect(await friends()).toContain("mcp__krewbot__friend_ask");
  t.app.services.settings.file.update((d) => void (d.alpha = { friends: false }));
  expect(await friends()).toEqual([]);
}, 60_000);
