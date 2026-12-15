// Workers on the OpenCode engine: OpenCode 2's `subagent` (always in the background),
// each worker a child session of the chat's, with its own chat; its result wakes the chat's session, whose reply
// KrewBot takes.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { standInBrowser, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeEach(async () => {
  t = await startTestServer({
    chatsBrowse: false,
    provider: "anthropic",
    keepOpenMs: 1_000,
    browserLaunch: async () => ({
      ...standInBrowser(),
      cdp: { send: async () => ({ cookies: [] }) } as unknown as ReturnType<typeof standInBrowser>["cdp"],
    }),
  });
}, 30_000);
afterEach(async () => {
  await t?.stop();
}, 30_000);
// Nothing a test started may run into the next one (its scripted replies, its approvals).

beforeEach(() => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
});

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const startWorker = (brief: string, title: string) => ({
  tools: [{ name: "subagent", input: { description: title, prompt: brief, agent: "worker" } }],
});
const workerOf = async (chatId: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chatId)!;
const stateOf = async (id: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.id === id)?.state;
const messagesOf = async (chatId: string) => (await t.host.call("messages.list", { chatId, limit: 200 })).messages;

const qa = async () => (await t.host.call("chats.create", { title: "QA" })).chat.id;
const cards = async (id: string) =>
  (await messagesOf(id))
    .flatMap((m) => m.parts)
    .filter((p) => p.type === "card")
    .map((p) => p.card);
const workerFor = async (parent: string) => t.app.services.chats.createWorker(parent, "Fixture");
const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;
const card = (worker: string, n = 1, kind = "purchase") =>
  t.app.services.approvals.queue(
    worker,
    "browser_click",
    JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { url: "https://example.test/shop", n } }),
    "Fixture action " + n,
    { kind, scope: "example.test" },
  );
const decide = (id: number, decision: "approve" | "reject", opts = {}) => t.host.call("approvals.decide", { id, decision, ...opts });
test("approval is visible in parent, deduplicated locally, separate for sibling jobs", async () => {
  const p = await qa();
  const a = await workerFor(p),
    b = await workerFor(p);
  const first = card(a.id),
    another = card(b.id);
  expect(card(a.id).id).toBe(first.id);
  expect(another.id).not.toBe(first.id);
  expect((await pending()).filter((x) => x.parentChatId === p)).toHaveLength(2);
  await decide(first.id, "reject");
  expect((await pending()).filter((x) => x.parentChatId === p).map((a) => a.id)).toEqual([another.id]);
  await decide(another.id, "reject");
  for (const w of [a, b]) t.app.services.chats.endWorker(w.id);
});
test("unrelated parent question preserves pending approval, rejection wakes waiter and cannot be reversed", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id);
  const waiting = t.app.services.approvals.waitFor(a.id, 15000);
  t.fake.enqueue({ text: "Friday." });
  expect(textOf(await t.ask(p, "What day?"))).toContain("Friday");
  expect((await pending()).some((x) => x.id === a.id)).toBe(true);
  await decide(a.id, "reject");
  expect((await waiting).status).toBe("rejected");
  await expect(decide(a.id, "approve")).rejects.toThrow(/already rejected/);
  t.app.services.chats.endWorker(w.id);
});
test("ask-only offers no Always, one of two simultaneous answers takes effect", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id);
  await expect(decide(a.id, "approve", { always: true })).rejects.toThrow(/always/);
  expect(t.app.services.approvals.get(a.id).status).toBe("pending");
  const answers = await Promise.allSettled([decide(a.id, "approve"), decide(a.id, "reject")]);
  expect(answers.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  t.app.services.chats.endWorker(w.id);
});
test("stopping a task expires its request and rejects a late answer", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id);
  const waiting = t.app.services.approvals.waitFor(a.id, 2000);
  await t.host.call("workers.stop", { id: w.id });
  expect((await waiting).status).toBe("expired");
  await expect(decide(a.id, "approve")).rejects.toThrow(/expired/);
});
test("ended worker checkout instructions let the original task perform the requested browser step", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id);
  t.app.services.chats.endWorker(w.id);
  let note = "",
    result = "";
  t.fake.enqueueWorker(
    (req) => {
      note = req.lastUser;
      return { tools: [{ name: "krewbot_browser_open", input: { url: "https://example.test/shop" } }] };
    },
    (req) => {
      result = req.toolResults.at(-1)?.text ?? "";
      return { text: "Checked." };
    },
  );
  await decide(a.id, "approve");
  await until("browser step", () => !!result, 20000);
  expect(note).toContain("Finish it in your own browser");
  expect(result).toContain("Before opening example.test");
  expect(await cards(p)).toContain("site_login");
}, 35000);
test("live OpenCode worker receives message hand-back in its own run", async () => {
  const p = await qa();
  t.fake.enqueue(startWorker("Compare shoes.", "Shoes"), { text: "Checking." });
  let next = "";
  t.fake.enqueueWorker({ tools: [{ name: "shell", input: { command: "sleep 4", description: "Wait" } }] }, (req) => {
    next = JSON.stringify(req.body);
    return { text: "Done." };
  });
  await t.ask(p, "Find shoes");
  await until("worker", async () => !!(await workerOf(p)));
  const w = await workerOf(p);
  const { id } = await t.app.services.browsers.openPage(w.id, "about:blank");
  await t.host.call("browser.takeOver", { id });
  t.fake.enqueue({ text: "I will continue." });
  await t.ask(p, "Please continue now.");
  const held = (await t.host.call("browsers.list", {})).browsers.find((b) => b.id === id)?.takenOver;
  await until("report", () => !!next);
  expect(held).toBe(false);
  expect(next).toContain("Take a fresh snapshot");
}, 45000);
test("always for an eligible site is separate from revocation and purchase decisions", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id, 11, "browser-act");
  expect(a.offersAlways).toBe(true);
  await decide(a.id, "approve", { always: true });
  const list = async () => (await t.host.call("always.list", {})).always.filter((a) => a.kind === "browser-act");
  expect(await list()).toHaveLength(1);
  await t.host.call("always.backToAsk", { kind: "browser-act", scope: "example.test" });
  expect(await list()).toHaveLength(0);
  t.app.services.chats.endWorker(w.id);
});
test("retry on expired task card resumes its owner only once", async () => {
  const { PAGE_CLOSED } = await import("../../src/approvals/approvals.ts");
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id);
  t.app.services.chats.endWorker(w.id);
  t.app.services.approvals.expire(PAGE_CLOSED, () => true, w.id);
  let note = "";
  t.fake.enqueueWorker((req) => {
    note = req.lastUser;
    return { text: "Retrying fixture." };
  });
  await t.host.call("approvals.retry", { id: a.id });
  await expect(t.host.call("approvals.retry", { id: a.id })).rejects.toThrow(/once/);
  await t.app.services.turns.idle(w.id);
  await until("retry reply", async () => (await messagesOf(p)).some((m) => textOf(m).includes("Retrying fixture.")), 10000);
  expect(note).toContain("ask for a new approval");
});
test("explicit browser hand-back after a real OpenCode worker ended reaches the main chat", async () => {
  const p = await qa();
  t.fake.enqueue(startWorker("Review page.", "Review"), { text: "Checking." });
  t.fake.enqueueWorker(
    { tools: [{ name: "shell", input: { command: "sleep 2", description: "Wait" } }] },
    () => ({ tools: [{ name: "krewbot_browser_show_user", input: { browser: id, reason: "Please review." } }] }),
    () => ({ text: "Please review." }),
  );
  t.fake.enqueue({ text: "Please review in your browser." });
  await t.ask(p, "Review page");
  await until("worker", async () => !!(await workerOf(p)));
  const w = await workerOf(p);
  const { id } = await t.app.services.browsers.openPage(w.id, "about:blank");
  await until(
    "initial delivery",
    async () => (await messagesOf(p)).some((m) => m.status === "complete" && textOf(m).includes("Please review in your browser.")),
    12000,
  );
  expect(await stateOf(w.id)).toBe("done");
  expect(await cards(p)).toContain("browser");
  expect((await workerOf(p)).waitingFor).toBe("user");
  await t.host.call("browser.takeOver", { id });
  t.fake.fallback = () => ({ text: "Second step is complete." });
  await t.host.call("browser.handBack", { id });
  await t.app.services.turns.idle(w.id);

  const texts = async (chatId: string) => (await messagesOf(chatId)).filter((m) => m.author === "agent").map(textOf);
  expect((await texts(p)).filter((text) => text === "Second step is complete.")).toHaveLength(1);
}, 30000);
test("worker approval placed after completion for a normal site action can resume browser", async () => {
  const p = await qa(),
    w = await workerFor(p),
    a = card(w.id, 51, "browser-act");
  t.app.services.chats.endWorker(w.id);
  let result = "";
  t.fake.enqueueWorker({ tools: [{ name: "krewbot_browser_open", input: { url: "https://example.test/shop" } }] }, (req) => {
    result = req.toolResults.at(-1)?.text ?? "";
    return { text: "Done." };
  });
  await decide(a.id, "approve");
  await until("result", () => !!result, 12000);
  expect(result).toContain("Before opening example.test");
  expect(await cards(p)).toContain("site_login");
}, 20000);
test("a stopped job leaves no pending site consent request", async () => {
  const p = await qa(),
    w = await workerFor(p);
  await t.app.services.siteLogins.before(w.id, "https://example.com/");
  expect(await cards(w.id)).toContain("site_login");
  t.app.services.chats.endWorker(w.id);
  await t.host.call("workers.stop", { id: w.id });
  const open = (await messagesOf(w.id)).flatMap((m) => m.parts).filter((x) => x.type === "card" && x.card === "site_login" && !x.done);
  expect(open).toHaveLength(0);
});
test("delete original conversation with two pending tasks clears their approvals", async () => {
  const p = await qa(),
    a = await workerFor(p),
    b = await workerFor(p);
  const ids = [card(a.id).id, card(b.id).id];
  await t.host.call("chats.delete", { chatId: p });
  expect((await pending()).filter((x) => ids.includes(x.id))).toHaveLength(0);
});
test("one task finishes while another waits and the chat still receives just one decision", async () => {
  const p = await qa(),
    w = await workerFor(p),
    u = await workerFor(p);
  const a = card(w.id),
    b = card(u.id);
  t.app.services.chats.endWorker(w.id);
  t.fake.enqueueWorker({ text: "One decision received." });
  await decide(a.id, "approve");
  await t.app.services.turns.idle(p);
  await until("answer", async () => (await messagesOf(p)).some((m) => m.author === "agent" && m.status === "complete"));
  expect((await messagesOf(p)).filter((m) => m.author === "agent")).toHaveLength(1);
  expect((await pending()).some((x) => x.id === b.id)).toBe(true);
  await decide(b.id, "reject");
  t.app.services.chats.endWorker(u.id);
});

test("a closed review is withdrawn only from its own task and offers a fresh retry", async () => {
  const parent = await qa();
  const w = await workerFor(parent);
  const { chats, browsers } = t.app.services;
  const { id } = await browsers.openPage(w.id, "about:blank");
  const msg = chats.addMessage(w.id, "system", [{ type: "card", card: "browser", browser: { id, reason: "Check this page" } }]);
  browsers.hold(id, msg.id);
  chats.endWorker(w.id);
  await browsers.close(id);
  const timeline = await messagesOf(parent);
  expect(timeline.find((m) => m.id === msg.id)?.parts[0]).toMatchObject({ done: true, skipped: true });
  expect(await cards(parent)).toContain("stuck");
});
test("a reconnect paginates one request in order and interruption preserves its original owner", async () => {
  const p = await qa();
  const { chats, turns } = t.app.services;
  const w = await workerFor(p);
  chats.addMessage(p, "agent", [{ type: "text", text: "Checking." }]);
  const request = chats.addMessage(w.id, "system", [{ type: "card", card: "site_login", siteLogin: { site: "example.test" } }]);
  turns.rerun([w.id], "restart");
  const after = chats.addMessage(p, "agent", [{ type: "text", text: "I need your decision." }]);
  const page = await t.host.call("messages.list", { chatId: p, before: after.id, limit: 1 });
  expect(page.messages.map((m) => m.id)).toEqual([request.id]);
  expect(page.hasMore).toBe(true);
  expect(chats.worker(w.id).waitingFor).toBe("user");
  expect(chats.getMessage(request.id).chatId).toBe(w.id);
});
