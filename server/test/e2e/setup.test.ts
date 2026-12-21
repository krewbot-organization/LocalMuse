import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { startApp } from "../../src/app.ts";
import { pairDevice } from "../../src/client/client.ts";
import { setupDone, watchSetupCards } from "../../src/mcp/tools/setup.ts";
import { FIRST_RUN_NOTE } from "../../src/memory/instructions.ts";
import { SETUP_DONE_TEXT } from "../../src/settings/first-run.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });

describe("first run", () => {
  test("setup finishes only once a model works, with the assistant's greeting and its setup cards", async () => {
    expect((await t.host.call("server.info", {})).setupDone).toBe(false);
    await expect(t.host.call("setup.finish", {})).rejects.toThrow("Connect a model first");

    // A key the provider rejects: setup stays open and says why.
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: "sk-ant-oat01-not-a-real-token" });
    // A passcode is optional; this test sets one (setup-without-passcode.test.ts goes without).
    await expect(t.host.call("passcode.set", { code: "12a4" })).rejects.toThrow();
    await t.host.call("passcode.set", { code: "2468" });
    expect((await t.host.call("server.info", {})).passcode).toEqual({ set: true, version: 1 });
    t.fake.rejectAuth = true;
    await expect(t.host.call("setup.finish", {})).rejects.toThrow("The model didn't answer");
    expect((await t.host.call("server.info", {})).setupDone).toBe(false);

    // A working key: the assistant greets by name and offers the optional setup.
    t.fake.rejectAuth = false;
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    await t.host.call("settings.setAssistantName", { name: "Muse" });
    t.fake.enqueue(
      {
        tools: [
          tool("offer_setup", { what: "connection", connections: ["imap"], provider: "icloud", reason: "So I can watch your mail" }),
          tool("offer_setup", { what: "iphone", reason: "To reach me anywhere" }),
        ],
      },
      { text: "Hi, I'm Muse." },
    );
    const { info } = await t.host.call("setup.finish", {});
    expect(info.setupDone).toBe(true);

    const greeting = t.fake.mainRequests.at(0)!;
    expect(greeting.lastUser).toContain(`[KrewBot] ${SETUP_DONE_TEXT}`);
    // How to greet comes with it, not in the instructions, which stay the same after setup.
    expect(greeting.lastUser).toContain(FIRST_RUN_NOTE);
    expect(JSON.stringify(greeting.body.system)).not.toContain("## First run");
    const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
    const cards = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "card" && p.card === "setup" ? [p.setup!.what] : [])));
    expect(cards).toEqual(["connection", "iphone"]);
    expect(messages.some((m) => m.author === "agent" && textOf(m) === "Hi, I'm Muse.")).toBe(true);

    // Done is done: a second call doesn't greet again.
    const before = t.fake.mainRequests.length;
    await t.host.call("setup.finish", {});
    expect(t.fake.mainRequests.length).toBe(before);
  }, 90_000);

  test("pairing the iPhone finishes its open card and tells the agent; it isn't offered again", async () => {
    const { link } = await t.host.call("pairing.create", {});
    const payload = JSON.parse(Buffer.from(new URL(link).searchParams.get("d")!, "base64url").toString());
    t.fake.enqueue({ text: "Your iPhone is set up." });
    const toldAgent = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "Your iPhone is set up.",
      60_000,
    );
    await pairDevice(t.baseUrl, payload.code, "Test iPhone", "iphone");
    await toldAgent;
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("The user finished the setup your card offered (use KrewBot on an iPhone)");
    const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
    const cards = messages.flatMap((m) =>
      m.parts.flatMap((p) => (p.type === "card" && p.card === "setup" ? [[p.setup!.what, !!p.done]] : [])),
    );
    expect(cards).toEqual([
      ["connection", false],
      ["iphone", true],
    ]);

    t.fake.enqueue({ tools: [tool("offer_setup", { what: "iphone", reason: "To reach me anywhere" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "can I use you on my phone?"))).toBe("Already done: no need to use KrewBot on an iPhone.");
  }, 60_000);

  test("cards finished before the server started are marked done quietly, without telling the agent", async () => {
    const s = t.app.services;
    // An old card for the passcode, which is set: the server restarts and finds it still open.
    const old = s.chats.addMessage(t.mainChatId, "system", [{ type: "card", card: "setup", setup: { what: "passcode", reason: "x" } }]);
    const told: string[] = [];
    const stop = watchSetupCards(
      s.events,
      s.chats,
      () => setupDone(s),
      (_chat, text) => told.push(text),
    );
    stop();
    expect(s.chats.getMessage(old.id).parts[0]).toMatchObject({ card: "setup", done: true });
    expect(told).toEqual([]);
  });

  test("the server starts again while a setup card is still open (the sweep reads the server info at start)", async () => {
    // The mail and calendar card from the first run is still open.
    await t.app.stop();
    const again = await startApp({
      ...t.dirs,
      onMac: true,
      secrets: "file",
      home: t.home,
      ports: { internal: 0, lan: null, tailnet: null },
      tailscaleHelper: null,
      sandbox: false,
      autoSchedules: false,
      autoCheckIn: false,
    });
    try {
      expect(again.services.info().setupDone).toBe(true);
      const open = again.services.chats.openCards("setup").map((f) => f.card.setup?.what);
      expect(open).toEqual(["connection"]);
    } finally {
      await again.stop();
    }
  }, 60_000);
});
