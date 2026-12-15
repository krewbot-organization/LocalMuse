import { readFileSync } from "node:fs";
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
  tools: [
    {
      name: "subagent",
      input: { description: title, prompt: brief, agent: "worker" },
    },
  ],
});
const workerOf = async (chatId: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chatId)!;
const stateOf = async (id: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.id === id)?.state;
const messagesOf = async (chatId: string) => (await t.host.call("messages.list", { chatId, limit: 200 })).messages;

for (const choice of ["allow", "decline"])
  test(
    "Whole Foods fresh task, reload and " + choice,
    async () => {
      const p = t.mainChatId;
      const site = "https://www.wholefoodsmarket.com/";
      const brief = "Check carbonara ingredients at Whole Foods for ZIP 98109. Browse only.";
      let report = "";
      t.fake.enqueue(startWorker(brief, "Shopping for carbonara"), {
        text: "I'll look for the ingredients.",
      });
      t.fake.enqueueWorker({ tools: [{ name: "krewbot_browser_open", input: { url: site } }] }, (req) => {
        report = req.toolResults.at(-1)?.text ?? "";
        return { text: "Waiting for permission. No cart changes." };
      });
      t.fake.enqueue({ text: "Please answer the consent card." });
      const appeared = t.host.waitFor(
        (e) =>
          e.type === "message.upserted" &&
          e.message.chatId === p &&
          e.message.parts.some((x) => x.type === "card" && x.card === "site_login" && !x.done),
        18000,
      );
      await t.ask(p, "OK let's shop. " + brief);
      await until(
        "parent report",
        async () => (await messagesOf(p)).some((m) => m.status === "complete" && textOf(m).includes("Please answer")),
        18000,
      );
      const w = await workerOf(p);
      const find = async (id: string) =>
        (await messagesOf(id)).filter((m) => m.parts.some((x) => x.type === "card" && x.card === "site_login" && !x.done));
      const onParent = await find(p),
        onChild = await find(w.id);
      const state = await stateOf(w.id);
      const req = onParent[0];
      expect(req).toBeDefined();
      expect(await appeared).toMatchObject({ message: { id: req!.id } });
      expect(onParent).toHaveLength(1);
      expect(onChild.map((m) => m.id)).toEqual([req!.id]);
      expect(req!.chatId).toBe(p);
      expect(state).toBe("done");
      expect((await workerOf(p)).waitingFor).toBe("user");
      expect(report).toContain("Before opening");
      const reader = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8").trim());
      const reloaded = (await reader.call("messages.list", { chatId: p })).messages.filter((m) => m.id === req!.id).length;
      t.fake.enqueue({ text: "Tomorrow is Wednesday." });
      expect(textOf(await t.ask(p, "What day is tomorrow?"))).toContain("Wednesday");
      const openAfterQuestion = (await find(p)).length;
      const answer = async () =>
        choice === "allow"
          ? t.host.call("browser.answerSiteLogin", { messageId: req!.id })
          : t.host.call("cards.decline", { messageId: req!.id });
      let continued = 0;
      t.fake.fallback = () => {
        continued++;
        return { text: "Shopping step resumed." };
      };
      const updated = reader.waitFor(
        (e) =>
          e.type === "message.upserted" &&
          e.message.chatId === p &&
          e.message.id === req!.id &&
          e.message.parts.some((x) => x.type === "card" && !!x.done),
        10000,
      );
      await answer();
      await updated;
      const replay = await answer().then(
        () => "accepted",
        () => "refused",
      );
      await t.app.services.turns.idle(w.id);
      await t.app.services.turns.idle(p);
      expect(await find(p)).toHaveLength(0);
      const count = async (id: string) =>
        (await messagesOf(id)).filter((m) => m.author === "agent" && textOf(m).includes("Shopping step resumed.")).length;
      let lookups = 0;
      const sites = t.app.services.siteLogins;
      sites.discover = async () => {
        lookups++;
        return [];
      };
      const next = await sites.before(w.id, site);
      expect(lookups).toBe(choice === "allow" ? 1 : 0);
      expect(next).toBeUndefined();
      const data = {
        lookups,
        reloaded,
        openAfterQuestion,
        replay,
        continued,
        parent: await count(p),
        child: await count(w.id),
        discovery: t.app.services.settings.file.value.browser?.discovery,
      };
      expect(data).toMatchObject({
        reloaded: 1,
        openAfterQuestion: 1,
        replay: "refused",
        continued: 1,
        parent: 1,
        child: 1,
        discovery: choice === "allow",
      });
    },
    35000,
  );
