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
  const account = t.app.services.account as unknown as { roleOf: (d: { name?: string }) => string | undefined };
  account.roleOf = (d) => (d.name === "Guest's iPhone" ? "guest" : "owner");
  await t.host.call("settings.setAlpha", { id: "friends", enabled: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const OWNER_ONLY = "only its owner can do that";

test("a guest can't change the model, keys, vault, sharing or turn full access on", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [
    ["settings.setModel", { provider: "anthropic", token: "sk-ant-api03-guest-test" }],
    ["settings.signIn.start", { provider: "claude-subscription", here: true }],
    ["settings.setSearchKey", { service: "tavily", key: "tvly-guest-test-key" }],
    ["settings.setMetricsToken", { token: "metrics-guest-test-token" }],
    ["vault.set", { name: "x", kind: "secret", site: "example.com", value: "v" }],
    ["vault.remove", { name: "x" }],
    ["friends.createInvite", { label: "Sam" }],
    ["friends.setSharing", { friendId: "f1", sharing: {} }],
    ["friends.remove", { friendId: "f1" }],
    ["settings.setFullAccess", { enabled: true }],
  ];
  for (const [method, params] of calls) await expect(guest.call(method as never, params as never), method).rejects.toThrow(OWNER_ONLY);
  // Turning it off is anyone's: it only narrows.
  await guest.call("settings.setFullAccess", { enabled: false });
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
