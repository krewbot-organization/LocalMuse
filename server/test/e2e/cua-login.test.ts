// A login card for a browser window on the owner's Mac (Computer use): the model names only the window; the Mac reads
// the browser, its tab's real address and whether a password field shows; the owner takes the card; code on the Mac
// fills it into that window. The model never sees the login. A stand-in Mac app answers over the real device connection.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
const mac = {
  target: { browser: "chrome", url: "https://www.example.test/login", password: true } as Record<string, unknown>,
  fill: "filled",
  ops: [] as Array<{ op: string; args: Record<string, unknown> }>,
};

function registerMac(client: LocalMuseClient, tools: string[]) {
  client.onEvent((e) => {
    if (e.type !== "mac.call" || e.tool !== "mac_cua") return;
    const { op, ...args } = e.args as { op: string } & Record<string, unknown>;
    mac.ops.push({ op, args });
    const list = ["get_browser_state", "get_window_state", "click"].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object" },
    }));
    const reply =
      op === "list"
        ? { text: JSON.stringify(list) }
        : op === "claim"
          ? { text: "ready" }
          : op === "login_target"
            ? { text: JSON.stringify(mac.target) }
            : op === "fill_login"
              ? mac.fill === "filled"
                ? { text: "filled" }
                : { text: mac.fill, isError: true }
              : { text: "ok" };
    void client.call("mac.result", { callId: e.callId, ...reply });
  });
  return client.call("mac.register", { tools });
}

const login = (chatId: string) => {
  t.fake.enqueue(
    { tools: [{ name: "mcp__krewbot__run_tool", input: { name: "cua_login", input: { pid: 42, window_id: 7 } } }] },
    (req) => ({
      text: req.toolResults.at(-1)!.text,
    }),
  );
  return t.ask(chatId, "sign in on the travel site and read my bookings");
};

const openCard = (chatId: string) =>
  t.app.services.chats
    .listMessages(chatId, { limit: 50 })
    .messages.flatMap((m) => m.parts.map((p) => ({ m, p })))
    .findLast(({ p }) => p.type === "card" && p.card === "browser_login" && !p.done);

beforeAll(async () => {
  t = await startTestServer();
  await registerMac(t.host, ["mac_cua", "mac_cua_login"]);
  await t.host.call("settings.setAlpha", { id: "cua", enabled: true });
  await until("login tool", () => t.app.services.mcp.title("cua_login"));
  await t.host.call("vault.set", {
    name: "travel",
    kind: "login",
    site: "example.test",
    username: "mara@example.test",
    password: "Kb-Made-Up-7741",
  });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("the owner takes the card; the Mac fills the saved login into that window; the model never sees it", async () => {
  mac.ops = [];
  const reply = textOf(await login(t.mainChatId));
  expect(reply).toContain("A login card for example.test is showing");
  // The site is the browser's, not the model's: the model gave only the window.
  expect(mac.ops.find((o) => o.op === "login_target")?.args).toMatchObject({ pid: 42, window_id: 7 });
  const card = openCard(t.mainChatId)!;
  expect(card.p.type === "card" && card.p.login).toMatchObject({ site: "example.test", saved: "travel" });
  expect(card.p.type === "card" && card.p.login?.browserId.startsWith("desktop:")).toBe(true);

  t.fake.enqueue({ text: "Signed in; your bookings are open." });
  const done = await t.host.call("browser.login", { messageId: card.m.id, useSaved: true });
  const fill = mac.ops.find((o) => o.op === "fill_login")!.args;
  expect(fill).toMatchObject({ pid: 42, window_id: 7, site: "example.test", username: "mara@example.test", password: "Kb-Made-Up-7741" });
  expect(done.message.parts.some((p) => p.type === "card" && p.done)).toBe(true);
  await t.app.services.turns.idle(t.mainChatId);
  // Nothing the model was sent holds the login.
  const sent = JSON.stringify(t.fake.mainRequests.map((r) => r.body));
  expect(sent).not.toContain("Kb-Made-Up-7741");
  expect(sent).toContain("The user logged in on example.test on their Mac");
  // A card is used once.
  await expect(t.host.call("browser.login", { messageId: card.m.id, useSaved: true })).rejects.toThrow();
});

test("the Mac refuses (the tab left the site): nothing is done, the card stays open with why", async () => {
  await login(t.mainChatId);
  const card = openCard(t.mainChatId)!;
  mac.fill = "The window isn't on example.test any more, so nothing was filled in.";
  await expect(t.host.call("browser.login", { messageId: card.m.id, useSaved: true })).rejects.toThrow("isn't on example.test any more");
  expect(openCard(t.mainChatId)?.m.id).toBe(card.m.id);
  mac.fill = "filled";
});

test("no card for Safari, other apps, a provider's own password page or a page without a password field", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ browser: "safari" }, "fingerprint"],
    [{ browser: "other" }, "Chrome, Edge and Brave windows only"],
    [{ browser: "chrome", url: "https://accounts.google.com/signin", password: true }, "never filled by KrewBot"],
    [{ browser: "chrome", url: "https://example.test/start", password: false }, "No password field shows"],
    [{ browser: "chrome", url: "file:///Users/x/login.html", password: true }, "isn't on a web page"],
  ];
  for (const [target, why] of cases) {
    mac.target = target;
    const chat = (await t.host.call("chats.create", {})).chat.id;
    expect(textOf(await login(chat))).toContain(why);
    expect(openCard(chat)).toBeUndefined();
  }
  mac.target = { browser: "chrome", url: "https://www.example.test/login", password: true };
});

test("a guest can't take a login card for the owner's Mac", async () => {
  await login(t.mainChatId);
  const card = openCard(t.mainChatId)!;
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  const guest = await t.connect(t.baseUrl, (await devices.addDevice("Guest's iPhone", "iphone", false)).token);
  const account = t.app.services.account as unknown as {
    roleOf: (d: { name?: string }) => string | undefined;
    macAccount: (d: { name?: string }) => string;
  };
  const [roleOf, macAccount] = [account.roleOf, account.macAccount];
  account.roleOf = (d) => (d.name === "Guest's iPhone" ? "guest" : "owner");
  account.macAccount = (d) => (d.name === "Guest's iPhone" ? "" : "");
  try {
    mac.ops = [];
    await expect(guest.call("browser.login", { messageId: card.m.id, useSaved: true })).rejects.toThrow();
    expect(mac.ops.some((o) => o.op === "fill_login")).toBe(false);
  } finally {
    account.roleOf = roleOf;
    account.macAccount = macAccount;
  }
});

test("an older Mac app (no login marker) gets no login tool", async () => {
  const old = await startTestServer();
  try {
    await registerMac(old.host, ["mac_cua"]);
    await old.host.call("settings.setAlpha", { id: "cua", enabled: true });
    await until("Cua tools", () => old.app.services.mcp.title("cua_click"));
    expect(old.app.services.mcp.title("cua_login")).toBeUndefined();
  } finally {
    await old.stop();
  }
});
