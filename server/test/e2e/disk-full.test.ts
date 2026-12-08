// A hosted volume that filled up (decided 2026-12-08): the reserve kept on it goes at start, KrewBot starts as usual
// and the person is told storage is full, instead of a server that can't start and can't say why. The disk's free
// space and its ENOSPC are played by the test.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { TurnRunner } from "../../src/turns/turn-runner.ts";
import { RELEASED_FILE, STORAGE_FULL_TEXT } from "../../src/core/disk-reserve.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const homes: string[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

/** A home whose volume has the reserve on it. */
function homeWithReserve(): { home: string; reserve: string } {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-full-")));
  homes.push(home);
  mkdirSync(join(home, "data"), { recursive: true });
  const reserve = join(home, "data", ".disk-reserve");
  writeFileSync(reserve, Buffer.alloc(1024));
  return { home, reserve };
}

const told = async (t: TestServer) =>
  (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.some((m) =>
    m.parts.some((p) => p.type === "card" && p.card === "notice" && p.notice?.text === STORAGE_FULL_TEXT),
  );

test("a start on a full disk releases the reserve, starts, and tells the person storage is full", async () => {
  const { home, reserve } = homeWithReserve();
  const t = await startTestServer({ onMac: false, home, statfs: () => ({ free: 1024 }) });
  try {
    expect(existsSync(reserve)).toBe(false);
    expect(await told(t)).toBe(true);
  } finally {
    await t.stop();
  }
}, 60_000);

test("a start whose write fails for want of space releases the reserve and does it again", async () => {
  const { home, reserve } = homeWithReserve();
  const fail = ChatStore.prototype.failInterruptedMessages;
  // Full until the reserve goes.
  ChatStore.prototype.failInterruptedMessages = function (this: ChatStore) {
    if (existsSync(reserve)) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return fail.call(this);
  };
  try {
    const t = await startTestServer({ onMac: false, home, statfs: () => ({ free: 10 * 1024 ** 3 }) });
    try {
      expect(existsSync(reserve)).toBe(false);
      expect(await told(t)).toBe(true);
    } finally {
      await t.stop();
    }
  } finally {
    ChatStore.prototype.failInterruptedMessages = fail;
  }
}, 60_000);

test("with room, the reserve stays and nothing is said", async () => {
  const { home, reserve } = homeWithReserve();
  const t = await startTestServer({ onMac: false, home, statfs: () => ({ free: 10 * 1024 ** 3 }) });
  try {
    expect(existsSync(reserve)).toBe(true);
    expect(await told(t)).toBe(false);
  } finally {
    await t.stop();
  }
}, 60_000);

test("the container freed the reserve before the start (its storage folder's mount): the start tells the person", async () => {
  const { home, reserve } = homeWithReserve();
  rmSync(reserve);
  writeFileSync(join(home, "data", RELEASED_FILE), "");
  const t = await startTestServer({ onMac: false, home, statfs: () => ({ free: 10 * 1024 ** 3 }) });
  try {
    expect(await told(t)).toBe(true);
    expect(existsSync(join(home, "data", RELEASED_FILE))).toBe(false);
  } finally {
    await t.stop();
  }
}, 60_000);

test("a turn whose write fails for want of space releases the reserve and tells the person", async () => {
  const { home, reserve } = homeWithReserve();
  const t = await startTestServer({ onMac: false, home, statfs: () => ({ free: 10 * 1024 ** 3 }) });
  const proto = TurnRunner.prototype as unknown as { buildPrompt: (...a: unknown[]) => unknown };
  const build = proto.buildPrompt;
  proto.buildPrompt = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: `sk-ant-oat01-${"x".repeat(80)}` });
    expect(existsSync(reserve)).toBe(true);
    const reply = await t.ask(t.mainChatId, "hello");
    expect(reply.error).toContain("the storage is full");
    expect(existsSync(reserve)).toBe(false);
    expect(await told(t)).toBe(true);
  } finally {
    proto.buildPrompt = build;
    await t.stop();
  }
}, 60_000);

test("hosted: the disk filling up while it runs releases the reserve within the minute's tick and tells the person", async () => {
  const { home, reserve } = homeWithReserve();
  const policyFile = join(home, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  let free = 10 * 1024 ** 3;
  const t = await startTestServer({ onMac: false, home, policyFile, tickMs: 50, statfs: () => ({ free }) });
  try {
    await Bun.sleep(200);
    expect(existsSync(reserve)).toBe(true);
    expect(await told(t)).toBe(false);
    free = 1024;
    const start = Date.now();
    while (existsSync(reserve) && Date.now() - start < 5_000) await Bun.sleep(50);
    expect(existsSync(reserve)).toBe(false);
    expect(await told(t)).toBe(true);
  } finally {
    await t.stop();
  }
}, 60_000);
