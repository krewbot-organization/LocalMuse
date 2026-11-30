// The person on the iPhone while the Mac that runs the assistant is locked or asleep (CLAUDE.md: the moment only
// one device can handle; test plan PERM-07, CONN-05). Locked, the Mac is awake: the server and the Mac app run on,
// so the iPhone's chat, its approvals and the Mac tools (the app answers mac.call without anyone at the Mac) all
// work with nothing done at the Mac. Asleep, nothing on the Mac runs: the iPhone's approval can't get through; once
// the Mac wakes it does, and the action runs then. The real server and engine with a scripted model; the Mac app is
// played by the host client (it registers and answers mac.call as the app does), the iPhone by a paired client.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import type { Message, ToolPart } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let phone: LocalMuseClient;
let token: string;
const macCalls: string[] = [];

beforeAll(async () => {
  t = await startTestServer();
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  token = (await devices.addDevice("Lee's iPhone", "iphone", false)).token;
  phone = await t.connect(t.baseUrl, token);
  // The Mac app, locked: still connected, answering its tools by itself.
  t.host.onEvent((e) => {
    if (e.type !== "mac.call") return;
    macCalls.push(e.tool);
    void t.host.call("mac.result", { callId: e.callId, text: `2 events today (${e.tool})` });
  });
  await t.host.call("mac.register", { tools: ["mac_calendar_events"] });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tools = (m: { parts: unknown[] }) => m.parts.filter((p): p is ToolPart => (p as ToolPart).type === "tool");
const macTool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });

/** The iPhone sends; the assistant's reply when its turn ends. */
async function askFromPhone(chatId: string, text: string): Promise<Message> {
  await phone.call("messages.send", { chatId, text });
  await t.app.services.turns.idle(chatId);
  const { messages } = await phone.call("messages.list", { chatId });
  return messages.findLast((m) => m.author === "agent")!;
}

test("Mac locked: from the iPhone, a Mac tool runs and an approval decided on the iPhone runs its action, nothing done at the Mac", async () => {
  const { chat } = await phone.call("chats.create", { title: "Away" });
  t.fake.enqueue({ tools: [macTool("mac_calendar_events", { from: "2026-11-22T00:00:00Z", to: "2026-11-23T00:00:00Z" })] }, (req) => ({
    text: req.toolResults.at(-1)!.text,
  }));
  expect(textOf(await askFromPhone(chat.id, "what's on today?"))).toContain("2 events today");
  expect(macCalls).toEqual(["mac_calendar_events"]);

  const command = "git push origin main";
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command } }] }, { text: "Queued for your OK." });
  const queued = tools(await askFromPhone(chat.id, "push it"))[0]!;
  expect(queued.status).toBe("awaiting_approval");
  // The iPhone sees the pending approval and decides it.
  const { approvals } = await phone.call("approvals.list", { status: "pending" });
  expect(approvals.map((a) => a.id)).toEqual([queued.approvalId!]);
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command } }] }, { text: "Pushed." });
  await phone.call("approvals.decide", { id: queued.approvalId!, decision: "approve" });
  await t.app.services.turns.idle(chat.id);
  const { messages } = await phone.call("messages.list", { chatId: chat.id });
  expect(textOf(messages.findLast((m) => m.author === "agent")!)).toBe("Pushed.");
  expect((await phone.call("approvals.list", {})).approvals.find((a) => a.id === queued.approvalId)!.status).toBe("used");
}, 60_000);

test("Mac asleep: the iPhone's approval can't get through while it sleeps; after the Mac wakes it does and the action runs then", async () => {
  const { chat } = await phone.call("chats.create", { title: "Asleep" });
  const command = "git push origin release";
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command } }] }, { text: "Queued for your OK." });
  const queued = tools(await askFromPhone(chat.id, "push the release"))[0]!;
  expect(queued.status).toBe("awaiting_approval");

  await t.host.call("system.willSleep", {});
  for (let i = 0; i < 40 && !phone.sleeping; i++) await Bun.sleep(50);
  expect(phone.sleeping).toBe(true);
  // A tap on Approve now: the Mac can't answer, and nothing was decided.
  await expect(phone.call("approvals.decide", { id: queued.approvalId!, decision: "approve" })).rejects.toThrow();
  expect((await t.host.call("approvals.list", { status: "pending" })).approvals.map((a) => a.id)).toContain(queued.approvalId!);

  await t.host.call("system.didWake", {});
  await t.app.services.turns.idle(chat.id);
  phone = await t.connect(t.baseUrl, token); // the iPhone's watch hears the Mac wake and connects again
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command } }] }, { text: "Pushed the release." });
  await phone.call("approvals.decide", { id: queued.approvalId!, decision: "approve" });
  await t.app.services.turns.idle(chat.id);
  const { messages } = await phone.call("messages.list", { chatId: chat.id });
  expect(textOf(messages.findLast((m) => m.author === "agent")!)).toBe("Pushed the release.");
  expect((await phone.call("approvals.list", {})).approvals.find((a) => a.id === queued.approvalId)!.status).toBe("used");
}, 60_000);
