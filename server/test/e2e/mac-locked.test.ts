// The Mac that runs the assistant with its screen locked (D137). The Mac app says so (mac.setLocked, on
// com.apple.screenIsLocked / screenIsUnlocked); the server keeps it (ServerInfo.macLocked, server.updated) so the
// iPhone's cards that need someone at the Mac say "Unlock your Mac to continue"; once it's unlocked, a card still
// open is checked again and the task carries on, even one whose watch ran out during the lock. The real server and
// engine with a scripted model; the Mac app is played by the host client, the iPhone by a paired client.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { LocalMuseClient } from "../../src/client/client.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import type { MacPermissionState, Message } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let phone: LocalMuseClient;
let notes: MacPermissionState = "not-asked";
const phoneInfo: Array<boolean | undefined> = [];
const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });

beforeAll(async () => {
  t = await startTestServer();
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  phone = await t.connect(t.baseUrl, (await devices.addDevice("Lee's iPhone", "iphone", false)).token);
  phone.onEvent((e: EventEnvelope) => {
    if (e.type === "server.updated") phoneInfo.push(e.info.macLocked);
  });
  t.host.onEvent((e) => {
    if (e.type !== "mac.call") return;
    const answer = (r: Record<string, unknown>) => void t.host.call("mac.result", { callId: e.callId, ...(r as { text: string }) });
    if (e.tool === "mac_permissions") {
      return answer({
        text: JSON.stringify([
          {
            id: "automation-notes",
            name: "Notes",
            purpose: "p",
            state: notes,
            howTo: "h",
            ...(notes === "not-asked" ? { canRequest: true } : {}),
          },
        ]),
      });
    }
    if (e.tool === "mac_notes_search" && notes !== "on") return answer({ text: "needs it", isError: true, needs: "automation-notes" });
    answer({ text: `ran ${e.tool}` });
  });
  await t.host.call("mac.register", { tools: ["mac_permissions", "mac_notes_search"] });
}, 30_000);
afterAll(async () => {
  phone?.close();
  await t?.stop();
}, 30_000);

async function until(ok: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 100; i++) {
    if (await ok()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out: ${what}`);
}

test("only the Mac app says its screen is locked", async () => {
  await expect(phone.call("mac.setLocked", { locked: true })).rejects.toThrow("Only the Mac app");
  expect((await phone.call("server.info", {})).macLocked).toBeUndefined();
});

test("locked: every device hears it; a card that needs the Mac waits; unlocked, it's checked again and the task carries on", async () => {
  t.fake.enqueue({ tools: [tool("mac_notes_search", { query: "trip" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
  expect(textOf(await t.ask(t.mainChatId, "find my trip notes"))).toContain("Stopped: this needs permission to control Notes");
  const { messages } = await phone.call("messages.list", { chatId: t.mainChatId });
  const card = messages.findLast((m: Message) => m.parts.some((p) => p.type === "card" && p.card === "mac_access"))!;

  await t.host.call("mac.setLocked", { locked: true });
  expect((await phone.call("server.info", {})).macLocked).toBe(true);
  await until(() => phoneInfo.at(-1) === true, "the iPhone hears the Mac locked");
  // The lock outlasts the card's watch (it stops after a while): the unlock alone picks it up again.
  t.app.services.macAccess.close();

  notes = "on"; // allowed at the Mac right after it's unlocked
  t.fake.enqueue(
    (req) => {
      expect(req.lastUser).toContain("The user allowed permission to control Notes");
      return { tools: [tool("mac_notes_search", { query: "trip" })] };
    },
    (req) => ({ text: req.toolResults.at(-1)!.text }),
  );
  await t.host.call("mac.setLocked", { locked: false });
  await until(() => phoneInfo.at(-1) === undefined, "the iPhone hears the Mac unlocked");
  expect((await phone.call("server.info", {})).macLocked).toBeUndefined();
  await until(async () => {
    const m = (await phone.call("messages.list", { chatId: t.mainChatId })).messages.find((x) => x.id === card.id)!;
    return m.parts.some((p) => p.type === "card" && p.done === true);
  }, "the card is done after the unlock");
  await t.app.services.turns.idle(t.mainChatId);
  const after = (await phone.call("messages.list", { chatId: t.mainChatId })).messages;
  expect(textOf(after.findLast((m) => m.author === "agent")!)).toStartWith("ran mac_notes_search\n(Ran on ");
}, 60_000);

test("a Mac app that disconnects while locked isn't left locked", async () => {
  const mac = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
  await mac.call("mac.register", { tools: ["mac_permissions"] });
  await mac.call("mac.setLocked", { locked: true });
  expect((await phone.call("server.info", {})).macLocked).toBe(true);
  mac.close();
  await until(async () => (await phone.call("server.info", {})).macLocked === undefined, "unlocked once it's gone");
  // The host Mac registers again: it never said it was locked.
  await t.host.call("mac.register", { tools: ["mac_permissions", "mac_notes_search"] });
  expect((await phone.call("server.info", {})).macLocked).toBeUndefined();
}, 30_000);
