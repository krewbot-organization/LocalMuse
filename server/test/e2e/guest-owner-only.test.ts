// A hosted assistant's guest does what its owner does, but managing it stays the owner's (security review
// 2026-12-06): the model and its keys, the vault, sharing with friends, and turning full access on. A guest still
// answers cards, Always included. The real server; the guest is a paired device the account calls a guest.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
let guest: Awaited<ReturnType<TestServer["connect"]>>;
beforeAll(async () => {
  t = await startTestServer();
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  guest = await t.connect(t.baseUrl, (await devices.addDevice("Guest's iPhone", "iphone", false)).token);
  const account = t.app.services.account as unknown as {
    roleOf: (d: { name?: string }) => string | undefined;
    macAccount: (d: { name?: string }) => string;
  };
  account.roleOf = (d) => (d.name === "Guest's iPhone" ? "guest" : "owner");
  account.macAccount = (d) => (d.name === "Guest's iPhone" ? "guest-account" : "");
  await t.host.call("settings.setAlpha", { id: "friends", enabled: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const OWNER_ONLY = "only its owner can do that";

test("a guest can't change the model provider, keys, the owner's vault, sharing or turn full access on", async () => {
  await t.host.call("vault.set", { name: "owners-key", kind: "secret", value: "v" });
  const calls: Array<[string, Record<string, unknown>]> = [
    ["settings.setModel", { provider: "anthropic", token: "sk-ant-api03-guest-test" }],
    ["settings.setModel", { provider: "openrouter" }],
    ["settings.signIn.start", { provider: "claude-subscription", here: true }],
    ["settings.setSearchKey", { service: "tavily", key: "tvly-guest-test-key" }],
    ["settings.setMetricsToken", { token: "metrics-guest-test-token" }],
    ["vault.set", { name: "owners-key", kind: "secret", value: "replaced" }],
    ["vault.remove", { name: "owners-key" }],
    ["friends.createInvite", { label: "Sam" }],
    ["friends.setSharing", { friendId: "f1", sharing: {} }],
    ["friends.remove", { friendId: "f1" }],
    ["settings.setFullAccess", { enabled: true }],
  ];
  for (const [method, params] of calls) await expect(guest.call(method as never, params as never), method).rejects.toThrow(OWNER_ONLY);
  // Turning it off is anyone's: it only narrows.
  await guest.call("settings.setFullAccess", { enabled: false });
  // A guest picks the model within the owner's provider, and saves its own logins.
  const provider = (await t.host.call("server.info", {})).model.provider!;
  await expect(guest.call("settings.setModel", { provider: provider as never, model: "guest-picked-model" })).resolves.toBeDefined();
  expect(
    (await guest.call("vault.set", { name: "guests-shop", kind: "login", site: "shop.example", username: "g", password: "p" })).entries.map(
      (e) => e.name,
    ),
  ).toContain("guests-shop");
});

test("a guest replaces and removes only the vault entries it saved; the owner any (security review 2026-12-06)", async () => {
  await guest.call("vault.set", { name: "guests-own", kind: "secret", value: "first" });
  await t.host.call("vault.set", { name: "owners-other", kind: "secret", value: "o" });
  const list = (await guest.call("vault.list", {})).entries;
  expect(list.find((e) => e.name === "guests-own")?.readOnly).toBeUndefined();
  expect(list.find((e) => e.name === "owners-other")?.readOnly).toBe(true);
  // The host (the owner) sees nothing read-only.
  expect((await t.host.call("vault.list", {})).entries.some((e) => e.readOnly)).toBe(false);
  await guest.call("vault.set", { name: "guests-own", kind: "secret", value: "second" });
  await expect(guest.call("vault.set", { name: "owners-other", kind: "secret", value: "x" })).rejects.toThrow(OWNER_ONLY);
  await expect(guest.call("vault.remove", { name: "owners-other" })).rejects.toThrow(OWNER_ONLY);
  await guest.call("vault.remove", { name: "guests-own" });
  await t.host.call("vault.remove", { name: "owners-other" });
});

test("a model key asked for in a guest's chat goes to the owner, who alone can fill it", async () => {
  const chatId = (await guest.call("chats.create", {})).chat.id;
  const tool = {
    name: "mcp__krewbot__request_secret",
    input: { kind: "model-token", provider: "anthropic", reason: "The key stopped working" },
  };
  t.fake.enqueue({ tools: [tool] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
  const { message } = await guest.call("messages.send", { chatId, text: "why don't you answer?" });
  await t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chatId && e.message.id !== message.id && e.message.status === "complete",
    60_000,
  );
  await t.app.services.turns.idle(chatId);
  const cardIn = (id: string) =>
    t.app.services.chats
      .listMessages(id, { limit: 200 })
      .messages.find((m) => m.parts.some((p) => p.type === "card" && p.card === "secret_request"));
  expect(cardIn(chatId)).toBeUndefined();
  const card = cardIn(t.mainChatId)!;
  expect(card).toBeDefined();
  await expect(guest.call("secrets.submit", { messageId: card.id, value: "sk-ant-api03-guest-test" })).rejects.toThrow(OWNER_ONLY);
});

test("a guest answers a card, Always included, but can't turn full access on from it", async () => {
  const approvals = t.app.services.approvals;
  const queue = () =>
    approvals.queue(
      t.mainChatId,
      "run_outside_sandbox",
      JSON.stringify({ n: Math.random() }),
      "Run outside the sandbox: echo hi (a test)",
      {
        kind: "push-code",
      },
    );
  const first = queue();
  await expect(guest.call("approvals.decide", { id: first.id, decision: "approve", fullAccess: true })).rejects.toThrow(OWNER_ONLY);
  const { approval } = await guest.call("approvals.decide", { id: first.id, decision: "approve", always: true });
  expect(approval.status).toBe("approved");
  expect(approvals.isAlways([{ kind: "push-code", scope: "" }])).toBe(true);
});
