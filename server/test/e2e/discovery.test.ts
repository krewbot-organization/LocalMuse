import { expect, test } from "bun:test";
import { startFakeComposioConnect } from "../support/fake-composio-connect.ts";
import { until } from "../support/wait.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { REAL_TOKEN, startTestServer, textOf } from "../support/harness.ts";

for (const provider of ["claude-subscription", "anthropic"] as const)
  test(
    provider + " retrying setup cannot duplicate the fixed welcome or expose the model probe",
    async () => {
      const t = await startTestServer({ configureModel: false });
      try {
        expect((await t.host.call("server.info", {})).assistantName).toBe("KrewBot");
        await t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
        await Promise.all([t.host.call("setup.finish", {}), t.host.call("setup.finish", {})]);
        const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
        expect(messages.map((m) => textOf(m))).toEqual(["Hey! 👋 I'm KrewBot, your personal assistant."]);
        expect(messages[0]?.clientMsgId).toBe("krewbot-welcome");
        t.fake.enqueue(
          {
            tools: [
              {
                name: provider === "anthropic" ? "krewbot_offer_setup" : "mcp__krewbot__offer_setup",
                input: { what: "name", reason: "Personalize your assistant" },
              },
            ],
          },
          { text: "I can plan a trip." },
        );
        expect(textOf(await t.ask(t.mainChatId, "What can you do?"))).toBe("I can plan a trip.");
        await expect(
          t.host.call("messages.send", { chatId: t.mainChatId, text: "What can you do?", clientMsgId: "krewbot-discover" }),
        ).rejects.toThrow("no longer available");
        expect(JSON.stringify(t.fake.mainRequests.at(-1)?.body.system)).toContain("Write like a capable friend");
        expect(t.app.services.chats.findByClientId(t.mainChatId, "krewbot-name-invite")).toBeFalsy();
        for (let i = 0; i < 2; i++) {
          t.fake.enqueue(
            {
              tools: [
                {
                  name: provider === "anthropic" ? "krewbot_offer_setup" : "mcp__krewbot__offer_setup",
                  input: { what: "name", reason: "Personalize your assistant" },
                },
              ],
            },
            { text: "Done." },
          );
          await t.ask(t.mainChatId, "Thank you");
        }
        const history = await t.host.call("messages.list", { chatId: t.mainChatId });
        expect(history.messages.filter((m) => m.clientMsgId === "krewbot-name-invite")).toHaveLength(1);
      } finally {
        await t.stop();
      }
    },
    60000,
  );

for (const provider of ["claude-subscription", "anthropic"] as const)
  test(
    provider + " morning offers use an existing connection card and alert without creating urgent work",
    async () => {
      let now = Date.now() + 86400000;
      const t = await startTestServer({ clock: () => now, provider });
      try {
        const { chats, settings, checkIn } = t.app.services;
        settings.finishSetup();
        chats.addMessage(t.mainChatId, "user", [{ type: "text", text: "I review pull requests every morning." }]);
        chats.addMessage(t.mainChatId, "agent", [{ type: "text", text: "Here's the summary." }]);
        const alerts: string[] = [];
        t.host.onEvent((e) => {
          if (e.type === "alert") alerts.push(e.body);
        });
        const offer = "OFFER github Want help keeping up with pull requests?";
        t.fake.enqueue({ text: offer });
        const result = await checkIn.runMissedMorning();
        expect(result).toMatchObject({ ran: true, morning: true, ok: true, urgent: 0, posted: true });
        expect(t.fake.mainRequests.at(-1)?.lastUser).toContain("github (GitHub)");
        const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
        expect(messages.at(-1)?.parts[0]).toMatchObject({
          type: "card",
          card: "connector_request",
          connector: { name: "GitHub", url: "composio:github" },
        });
        expect(alerts).toEqual(["I have an idea for how GitHub could help you."]);
        now += 86400000;
        t.fake.enqueue({ text: offer });
        expect(await checkIn.runMissedMorning()).toMatchObject({ posted: false });
        expect(alerts).toHaveLength(1);
      } finally {
        await t.stop();
      }
    },
    60000,
  );

for (const provider of ["anthropic", "claude-subscription"] as const) {
  test(
    provider + " a changed key invalidates the probe and its status",
    async () => {
      const ready = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      let upstream: string;
      const proxy = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const res = await fetch(upstream + new URL(req.url).pathname, {
            method: req.method,
            headers: req.headers,
            body: await req.arrayBuffer(),
          });
          ready.resolve();
          await release.promise;
          return res;
        },
      });
      const t = await startTestServer({ configureModel: false, modelUpstream: proxy.url.origin });
      try {
        upstream = t.fake.url;
        await t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
        const pending = t.host.call("setup.finish", {});
        await ready.promise;
        await t.host.call("settings.setModel", { provider, token: "sk-ant-oat01-replacement-test-token" });
        release.resolve();
        await expect(pending).rejects.toThrow("selected model changed");
        expect(t.app.services.settings.setupDone).toBe(false);
        expect(t.app.services.settings.model.status).toBe("unknown");
      } finally {
        release.resolve();
        proxy.stop(true);
        await t.stop();
      }
    },
    30000,
  );

  test(
    provider + " an active side chat suppresses morning suggestions",
    async () => {
      const t = await startTestServer({ provider, clock: () => Date.now() + 86400000 });
      try {
        const { chats, settings, checkIn, turns } = t.app.services;
        settings.finishSetup();
        chats.addMessage(t.mainChatId, "user", [{ type: "text", text: "I review pull requests." }]);
        chats.addMessage(t.mainChatId, "agent", [{ type: "text", text: "Done." }]);
        const other = chats.create("other").id;
        t.fake.route = (r) =>
          r.lastUser.includes("Plan my trip") ? { text: "Working.", hangMs: 3000 } : { text: "OFFER github Shall I monitor your PRs?" };
        const work = t.ask(other, "Plan my trip");
        for (let i = 0; i < 500 && !t.fake.mainRequests.length; i++) await Bun.sleep(20);
        expect(turns.isBusy(other)).toBe(true);
        expect(await checkIn.runMissedMorning()).toMatchObject({ posted: false });
        await work;
      } finally {
        await t.stop();
      }
    },
    30000,
  );
}

for (const provider of ["anthropic", "claude-subscription"] as const)
  test(
    provider + " a prior answer does not override a naming refusal",
    async () => {
      const t = await startTestServer({ configureModel: false });
      try {
        await t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
        await t.host.call("setup.finish", {});
        t.fake.enqueue({ text: "Four." });
        await t.ask(t.mainChatId, "What is two plus two?");
        for (const question of ["Read my urgent mail. Please never ask me to rename you.", "Thanks."]) {
          t.fake.enqueue(
            {
              tools: [
                {
                  name: provider === "anthropic" ? "krewbot_offer_setup" : "mcp__krewbot__offer_setup",
                  input: { what: "name", reason: "Personalize your assistant" },
                },
              ],
            },
            { text: "I cannot do that yet." },
          );
          await t.ask(t.mainChatId, question);
          expect(t.app.services.chats.findByClientId(t.mainChatId, "krewbot-name-invite")).toBeFalsy();
        }
      } finally {
        await t.stop();
      }
    },
    30000,
  );

for (const provider of ["anthropic", "claude-subscription"] as const)
  test(
    provider + " welcome tap has one authored answer, one optional card, and no model turn",
    async () => {
      const t = await startTestServer({ configureModel: false });
      try {
        const chatId = t.mainChatId;
        await t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
        await t.host.call("setup.finish", {});
        t.fake.reset();
        const tap = { chatId, text: "What can you do?", clientMsgId: "krewbot-discover" };
        const [a, b] = await Promise.all([t.host.call("messages.send", tap), t.host.call("messages.send", tap)]);
        expect(a.message.id).toBe(b.message.id);
        const { messages } = await t.host.call("messages.list", { chatId });
        expect(messages).toHaveLength(4);
        expect(textOf(messages[2]!)).toBe(
          "I can plan trips, book flights, and catch important emails before you miss them.\n\nWant to start with your inbox?",
        );
        expect(messages[3]?.parts[0]).toMatchObject({
          card: "connector_request",
          connector: { name: "Gmail", url: "composio:gmail", action: "composio" },
        });
        await t.host.call("cards.decline", { messageId: messages[3]!.id });
        await t.host.call("messages.send", tap);
        expect(t.app.services.turns.isBusy(chatId)).toBe(false);
        expect(t.fake.mainRequests).toHaveLength(0);
        expect(t.app.services.chats.openCardsIn(chatId, ["connector_request"])).toHaveLength(0);
        t.fake.enqueue({ text: "€26.40 each." });
        expect(textOf(await t.ask(chatId, "Split dinner."))).toBe("€26.40 each.");
      } finally {
        await t.stop();
      }
    },
    30000,
  );

test("an existing mailbox removes the inbox question and connection card", async () => {
  const t = await startTestServer({ configureModel: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    await t.host.call("setup.finish", {});
    connectFakeMailbox(t, new FakeMailbox("qa@example.com"));
    const chatId = t.mainChatId;
    await t.host.call("messages.send", { chatId, text: "What can you do?", clientMsgId: "krewbot-discover" });
    const { messages } = await t.host.call("messages.list", { chatId });
    expect(messages).toHaveLength(3);
    expect(textOf(messages[2]!)).toBe("I can plan trips, book flights, and catch important emails before you miss them.");
  } finally {
    await t.stop();
  }
}, 30000);

for (const [before, app] of [
  [true, "gmail"],
  [false, "gmail"],
  [false, "outlook"],
] as const)
  test(
    app + " in Settings " + (before ? "before" : "after") + " the first tap settles the same card",
    async () => {
      const hub = startFakeComposioConnect();
      const t = await startTestServer({ configureModel: false, composioConnectUrl: hub.url });
      try {
        const chatId = t.mainChatId;
        await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
        await t.host.call("setup.finish", {});
        const tap = () => t.host.call("messages.send", { chatId, text: "What can you do?", clientMsgId: "krewbot-discover" });
        const cards = () => t.app.services.chats.openCardsIn(chatId, ["connector_request"]);
        if (!before) await tap();
        const { authUrl } = await t.host.call("apps.setUpComposio", {});
        const callbackUrl = (await fetch(authUrl!, { redirect: "manual" })).headers.get("location")!;
        await t.host.call("connectors.completeSignIn", { callbackUrl });
        await t.host.call("apps.connect", { id: app });
        if (before) await tap();
        expect(cards()).toHaveLength(1);
        if (before) expect(cards()[0]?.card.connector?.action).toBe("signin");
        hub.connected.add(app);
        await until("Gmail card closed", () => cards().length === 0, 20000);
        const receipt = t.app.services.chats.findByClientId(chatId, "krewbot-inbox")!.parts[0]!;
        if (app === "outlook") expect(receipt).toMatchObject({ done: true, skipped: true });
        expect(t.app.services.connectors.list().some((c) => c.url === "composio:" + app && c.status === "ok")).toBe(true);
      } finally {
        await t.stop();
        hub.stop();
      }
    },
    30000,
  );
