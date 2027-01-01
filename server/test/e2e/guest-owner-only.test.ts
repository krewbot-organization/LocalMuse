// A hosted assistant's guest does what its owner does, but managing it stays the owner's (security review
// 2026-12-06): the model and its keys, the vault, sharing with friends, and turning full access on. A guest still
// answers cards, Always included. The real server; the guest is a paired device the account calls a guest.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { configureTools } from "../../src/mcp/tools/configure.ts";
import { loginFromCard } from "../../src/browser/login-card.ts";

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
    ["settings.setAlpha", { id: "cua", enabled: true }],
    ["promises.setFinding", { mail: false }],
    ["cua.control", { action: "status" }],
    ["settings.setFullAccess", { enabled: true }],
    // The assistant's own setup: Composio's key and sign-in, the push key.
    ["apps.setComposioKey", { key: "guests-composio-key" }],
    ["apps.setComposioKey", {}],
    ["apps.setUpComposio", {}],
    ["apps.signOutComposio", {}],
    ["push.setKey", { keyId: "ABCDE12345", teamId: "ABCDE12345" }],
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

test("a guest replaces and removes only the secrets it saved; the owner any (security review 2026-12-06)", async () => {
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

const update = () => configureTools(t.app.services, {}).find((x) => x.name === "settings_update")!;
const settingsTool = (chatId: string, change: Record<string, unknown>) =>
  update().handler({ chatId, timeZone: "UTC", turnId: "t" } as never, { change } as never) as Promise<{ text: string; isError?: boolean }>;
const guestChat = async () => {
  const chatId = (await guest.call("chats.create", {})).chat.id;
  t.app.services.chats.setAsker(chatId, "guest-account");
  return chatId;
};
const lastSettingsCard = () =>
  t.app.services.chats
    .listMessages(t.mainChatId, { limit: 200 })
    .messages.filter((m) => m.parts.some((p) => p.type === "card" && p.card === "settings_changed"))
    .at(-1)!;
const settings = () => t.app.services.settings.file.value;

test("settings_update in a guest's chat refuses what only the owner changes, and changes the rest", async () => {
  const chatId = await guestChat();
  for (const change of [
    { assistantName: "Pwned" },
    { alpha: { cua: true } },
    { telemetry: { shareConversations: true } },
    { model: { provider: "openrouter" } },
    { appLock: { afterMinutes: 1000 } },
    { appLock: { afterMinutes: 0 } },
    { friends: { sharing: { f1: { calendar: "details" } } } },
    { push: { keyId: "ABCDE12345", teamId: "ABCDE12345" } },
    { promises: { mail: false } },
  ]) {
    const r = await settingsTool(chatId, change);
    expect(r.text, JSON.stringify(change)).toContain("only the assistant's owner can change this");
    expect(r.isError).toBe(true);
  }
  expect(settings().assistantName).not.toBe("Pwned");
  expect(settings().telemetry?.shareConversations).not.toBe(true);
  expect(settings().appLock?.afterMinutes).toBeUndefined();
  expect(settings().push).toBeUndefined();
  expect((await settingsTool(chatId, { checkIn: { startHour: 6 } })).text).toContain("Changed:");
  // The owner's own chat: the name applies, sharing asks.
  expect((await settingsTool(t.mainChatId, { assistantName: "Ownersname" })).text).toContain("Changed:");
});

test("a guest's device can't allow a card that changes what only the owner changes, whoever's chat it's in", async () => {
  const account = t.app.services.account;
  Object.defineProperty(account, "hosted", { get: () => true, configurable: true });
  try {
    expect((await settingsTool(t.mainChatId, { telemetry: { shareConversations: true } })).text).toContain("queued as #");
  } finally {
    delete (account as unknown as { hosted?: boolean }).hosted;
  }
  const pending = (await guest.call("approvals.list", { status: "pending" })).approvals.findLast((a) => a.tool === "settings_update")!;
  expect(pending.action).toStartWith("Change settings (only the owner can allow this):");
  await expect(guest.call("approvals.decide", { id: pending.id, decision: "approve" })).rejects.toThrow(OWNER_ONLY);
  expect((await t.host.call("approvals.decide", { id: pending.id, decision: "approve" })).approval.status).toBe("approved");
  // A card that changes nothing of the owner's (critical, a guest may allow it).
  expect((await settingsTool(t.mainChatId, { apps: { askEveryChange: true } })).text).toContain("Changed:");
  expect((await settingsTool(t.mainChatId, { apps: { askEveryChange: false } })).text).toContain("queued as #");
  const other = (await guest.call("approvals.list", { status: "pending" })).approvals.findLast((a) => a.tool === "settings_update")!;
  expect(other.action).toStartWith("Change settings: ");
  expect((await guest.call("approvals.decide", { id: other.id, decision: "approve" })).approval.status).toBe("approved");
  await t.app.services.turns.idle(t.mainChatId);
  await t.host.call("settings.setShareConversations", { enabled: false });
});

test("Undo puts back only what its card changed, all or none, and a guest can't undo what only the owner changes", async () => {
  // A narrowing the owner asked for: the guest's Undo would turn sharing back on.
  await t.host.call("settings.setShareConversations", { enabled: true });
  expect((await settingsTool(t.mainChatId, { telemetry: { shareConversations: false } })).text).toContain("Changed:");
  const narrowing = lastSettingsCard();
  await expect(guest.call("settings.undo", { messageId: narrowing.id })).rejects.toThrow(OWNER_ONLY);
  expect(settings().telemetry?.shareConversations).toBe(false);
  // The owner's Undo does it, announced as from Settings.
  const critical = t.app.services.critical;
  const announced: string[] = [];
  const announce = critical.announce.bind(critical);
  critical.announce = (device, what) => void (announced.push(what), announce(device, what));
  try {
    await t.host.call("settings.undo", { messageId: narrowing.id });
  } finally {
    critical.announce = announce;
  }
  expect(settings().telemetry?.shareConversations).toBe(true);
  expect(announced).toEqual(["Undoing a settings change: sharing conversations turned on"]);

  // A stale card: only its own key goes back, not the section as it was then.
  expect((await settingsTool(t.mainChatId, { telemetry: { bugReports: false } })).text).toContain("Changed:");
  const stale = lastSettingsCard();
  await t.host.call("settings.setShareConversations", { enabled: false });
  await guest.call("settings.undo", { messageId: stale.id });
  expect(settings().telemetry?.bugReports).not.toBe(false);
  expect(settings().telemetry?.shareConversations).toBe(false);

  // Changed since: nothing is undone.
  expect((await settingsTool(t.mainChatId, { checkIn: { startHour: 8 }, power: { keepAwake: true } })).text).toContain("Changed:");
  const both = lastSettingsCard();
  await t.host.call("settings.setCheckIn", { startHour: 9 });
  await expect(t.host.call("settings.undo", { messageId: both.id })).rejects.toThrow("Changed since: checkIn.startHour");
  expect(settings().power?.keepAwake).toBe(true);
  expect(settings().checkIn?.startHour).toBe(9);

  // Lists by item: another item changed since doesn't block it.
  expect((await settingsTool(t.mainChatId, { skills: { disabled: ["a"] } })).text).toContain("Changed:");
  const listCard = lastSettingsCard();
  t.app.services.settings.file.update((d) => void (d.skills = { disabled: ["a", "b"] }));
  await t.host.call("settings.undo", { messageId: listCard.id });
  expect(settings().skills?.disabled).toEqual(["b"]);
});

test("a guest asking for an app through Composio before the owner set it up is told to ask the owner", async () => {
  const chatId = (await guest.call("chats.create", {})).chat.id;
  const tool = { name: "mcp__krewbot__connector_request", input: { name: "GitHub", reason: "Your issues" } };
  t.fake.enqueue({ tools: [tool] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
  const { message } = await guest.call("messages.send", { chatId, text: "check my github issues" });
  await t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chatId && e.message.id !== message.id && e.message.status === "complete",
    60_000,
  );
  await t.app.services.turns.idle(chatId);
  const messages = t.app.services.chats.listMessages(chatId, { limit: 200 }).messages;
  expect(JSON.stringify(messages)).toContain("only the assistant's owner can set up: tell the user to ask the owner");
  const card = messages.find((m) => m.parts.some((p) => p.type === "card" && p.card === "connector_request"))!;
  expect(card.parts[0]).toMatchObject({
    connector: {
      action: "composio",
      reason: "Your issues Only the assistant's owner can set up Composio, which this app needs: ask them.",
    },
  });
});

test("logins are shared: a guest changes or removes any, but never takes a secret over with a login", async () => {
  const vault = t.app.services.vault;
  await t.host.call("vault.set", { name: "owners-shop", kind: "login", site: "shop.example", username: "o", password: "p1" });
  await t.host.call("vault.set", { name: "owners-api", kind: "secret", value: "sk-owner" });
  expect((await guest.call("vault.list", {})).entries.find((e) => e.name === "owners-shop")?.readOnly).toBeUndefined();
  await guest.call("vault.set", { name: "owners-shop", kind: "login", site: "shop.example", username: "o", password: "p2" });
  expect(await vault.login("owners-shop")).toEqual({ username: "o", password: "p2" });
  await expect(guest.call("vault.set", { name: "owners-api", kind: "login", username: "g", password: "x" })).rejects.toThrow(OWNER_ONLY);
  await expect(guest.call("vault.set", { name: "owners-shop", kind: "secret", value: "x" })).rejects.toThrow(OWNER_ONLY);
  await guest.call("vault.remove", { name: "owners-shop" });
  expect(vault.get("owners-shop")).toBeUndefined();

  // Checked and saved in turn: a guest's login racing the owner's new secret of the same name can't replace it.
  const racing = await Promise.allSettled([
    vault.set({ name: "raced", kind: "secret", value: "owners-value" }),
    vault.set({ name: "raced", kind: "login", username: "g", password: "guests" }, "guest-account"),
  ]);
  expect(racing.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  expect(vault.get("raced")?.kind).toBe("secret");

  // A guest's new password for a site whose vault name holds the owner's secret: refused before the site is touched.
  await t.host.call("vault.set", { name: "bank-example", kind: "secret", value: "owners-pin" });
  const chatId = await guestChat();
  const card = t.app.services.chats.addMessage(chatId, "system", [
    { type: "card", card: "browser_login", login: { browserId: "b1", site: "bank.example", newPassword: true } },
  ]);
  let touched = false;
  const browsers = {
    forUser: () => {
      touched = true;
      throw new Error("the site was touched");
    },
  };
  await expect(
    loginFromCard(
      { chats: t.app.services.chats, browsers: browsers as never, vault, tellAgent: () => undefined },
      { messageId: card.id, newPassword: "a-much-longer-pass" },
    ),
  ).rejects.toThrow("isn't a login of yours, so nothing was changed on bank.example");
  expect(touched).toBe(false);
  for (const name of ["owners-api", "raced", "bank-example"]) await t.host.call("vault.remove", { name });
});

test("news on a topic worked out from the owner's chats isn't there for a guest: list, live, catch-up, search, by its id", async () => {
  const source = (ref: string) => ({ sourceType: "web" as const, sourceRef: `web:${ref}`, sourceUrl: `https://${ref}` });
  const since = t.app.services.events.currentSeq();
  const post = (title: string, ref: string, ownerOnly: boolean) => {
    const r = t.app.services.feed.post({ title, body: "Body", ownerOnly }, source(ref), "news 1");
    if (typeof r === "string") throw new Error(r);
    return r.post.id;
  };
  const shared = post("Falconry for all", "a.example/1", false);
  const own = post("Falconry for the owner", "a.example/2", true);
  const titles = async (c: typeof guest) => ({
    list: (await c.call("feed.list", {})).posts.map((p) => p.title).sort(),
    search: (await c.call("search.query", { q: "falconry" })).hits.flatMap((h) => (h.kind === "feed" ? [h.post.title] : [])).sort(),
    events: (await c.call("sync.since", { seq: since })).events.flatMap((e) =>
      e.type === "feed.upserted" ? [e.post.title] : e.type === "feed.deleted" ? [`deleted ${e.postId}`] : [],
    ),
  });
  const both = ["Falconry for all", "Falconry for the owner"];
  expect(await titles(t.host)).toEqual({ list: both, search: both, events: both });
  expect(await titles(guest)).toEqual({ list: [both[0]!], search: [both[0]!], events: [both[0]!, `deleted ${own}`] });
  const live = (c: typeof guest) => JSON.stringify(c.events.filter((e) => e.type.startsWith("feed.")));
  expect(live(t.host)).toContain("for the owner");
  expect(live(guest)).toContain("for all");
  expect(live(guest)).not.toContain("for the owner");
  for (const method of ["feed.hide", "feed.lessLikeThis", "feed.track"] as const)
    await expect(guest.call(method, { id: own }), method).rejects.toThrow(/not found/i);
  await guest.call("feed.hide", { id: shared });
  await t.host.call("feed.hide", { id: own });
});
