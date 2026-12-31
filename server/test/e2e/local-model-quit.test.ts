// KrewBot quit while "Run on this Mac" downloads its model, before the first greeting: at the next start the download
// goes on by itself and the greeting comes, once, as if nothing had happened.
import { afterAll, afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { again, READY_TEXT, SETUP_DONE_TEXT } from "../../src/settings/first-run.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const weights = randomBytes(256 * 1024);
/** The first try gets half the file, then nothing more until the line is let go. */
let line: "stalls" | "fails" | "works" = "stalls";
const release: Array<() => void> = [];
const ranges: string[] = [];
const files = Bun.serve({
  port: 0,
  idleTimeout: 0,
  fetch(req) {
    const from = Number(req.headers.get("range")?.match(/bytes=(\d+)-/)?.[1] ?? 0);
    ranges.push(String(from));
    const rest = weights.subarray(from);
    const headers = {
      "content-length": String(rest.length),
      ...(from ? { "content-range": `bytes ${from}-${weights.length - 1}/${weights.length}` } : {}),
    };
    if (line === "fails") return new Response("down", { status: 503 });
    if (line === "works") return new Response(rest, { status: from ? 206 : 200, headers });
    const body = new ReadableStream({
      start(c) {
        c.enqueue(rest.subarray(0, weights.length / 2));
        release.push(
          () =>
            void Promise.resolve()
              .then(() => c.close())
              .catch(() => {}),
        );
      },
    });
    return new Response(body, { headers });
  },
});

const homes: string[] = [];
let t: TestServer | undefined;
// After every test, a failed one too: a server left running leaves its OpenCode behind when the tests end.
afterEach(async () => {
  for (const letGo of release.splice(0)) letGo();
  await t?.stop();
  t = undefined;
}, 30_000);
afterAll(() => {
  files.stop(true);
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  delete process.env.KREWBOT_LOCAL_MODEL_URL;
}, 30_000);

const localModel = {
  hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
  binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
  disk: () => ({ free: 100e9, total: 1000e9 }),
};
async function until(what: () => boolean | Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await what()) return;
  throw new Error("timed out");
}

const start = (home: string) => startTestServer({ sandbox: false, configureModel: false, localModel, home });
const shown = async () =>
  (await t!.host.call("messages.list", { chatId: t!.mainChatId })).messages.map((m) => [m.author, m.status, m.error, textOf(m)]);
const greeted = async () => (await shown()).some(([author, status, , text]) => author === "agent" && status === "complete" && text);

/** Set up with "Run on this Mac", half of the model here, and quit. */
async function quitDuringTheDownload(said?: string): Promise<string> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-quit-")));
  homes.push(home);
  process.env.KREWBOT_LOCAL_MODEL_URL = `http://127.0.0.1:${files.port}/models/tiny.gguf`;
  process.env.KREWBOT_LOCAL_MODEL_SHA256 = createHash("sha256").update(weights).digest("hex");
  process.env.KREWBOT_LOCAL_MODEL_SIZE = String(weights.length);
  line = "stalls";
  ranges.length = 0;
  t = await start(home);
  await t.host.call("settings.setModel", { provider: "mac-local" });
  await t.host.call("setup.finish", {});
  const part = join(t.dirs.dataDir, "models", "tiny.gguf.part");
  await until(() => existsSync(part) && statSync(part).size === weights.length / 2);
  if (said) await t.host.call("messages.send", { chatId: t.mainChatId, text: said });
  await t.stop();
  return home;
}

test("quit during the first download: it goes on at the next start, and the greeting comes once", async () => {
  const home = await quitDuringTheDownload();
  line = "works";
  t = await start(home);
  const alert = t.host.waitFor((e) => e.type === "alert", 60_000);
  await until(greeted);
  expect(await shown()).toEqual([
    ["system", "complete", undefined, SETUP_DONE_TEXT],
    ["agent", "complete", undefined, "Hello from the Mac."],
  ]);
  expect(ranges).toEqual(["0", String(weights.length / 2)]);
  // Nobody has the chat open: one notification.
  expect(await alert).toMatchObject({ chatId: t.mainChatId, body: READY_TEXT });

  // Said once: the next start says nothing more.
  await t.stop();
  t = await start(home);
  await t.app.services.turns.idle(t.mainChatId);
  expect(await shown()).toHaveLength(2);
  await t.stop();
}, 90_000);

test("offline at the next start, with a message waiting: the greeting is still owed, comes first and in its place", async () => {
  const home = await quitDuringTheDownload("Are you there?");
  line = "fails";
  t = await start(home);
  await t.app.services.turns.idle(t.mainChatId);
  expect(await greeted()).toBe(false);
  await t.stop();

  line = "works";
  t = await start(home);
  // The person is in the chat: they read it, so no notification.
  let alerts = 0;
  void t.host
    .waitFor((e) => e.type === "alert", 60_000)
    .then(
      () => alerts++,
      () => {},
    );
  await until(greeted);
  await t.app.services.turns.idle(t.mainChatId);
  await t.host.call("chats.markRead", { chatId: t.mainChatId });
  const lines = await shown();
  expect(lines.filter(([author]) => author === "system")).toHaveLength(1);
  expect(lines.slice(0, 3)).toEqual([
    ["system", "complete", undefined, SETUP_DONE_TEXT],
    ["agent", "complete", undefined, "Hello from the Mac."],
    ["user", "complete", undefined, "Are you there?"],
  ]);
  // Theirs was told why at the start without internet: that stays.
  expect(lines.at(-1)).toEqual(["agent", "error", "The model's download failed (HTTP 503)", ""]);
  await Bun.sleep(6_000);
  expect(alerts).toBe(0);
}, 90_000);

test("they wrote and left: the message isn't lost, and they hear it's ready", async () => {
  const home = await quitDuringTheDownload("Are you there?");
  line = "works";
  t = await start(home);
  const alert = t.host.waitFor((e) => e.type === "alert", 60_000);
  await until(greeted);
  await t.app.services.turns.idle(t.mainChatId);
  expect((await shown()).map(([author, status, error]) => [author, status, error])).toEqual([
    ["system", "complete", undefined],
    ["agent", "complete", undefined],
    ["user", "complete", undefined],
    ["agent", "complete", undefined],
  ]);
  expect(await alert).toMatchObject({ chatId: t.mainChatId, body: READY_TEXT });
}, 90_000);

test("still offline: the download is tried again by itself, until the person writes; the greeting comes with it", async () => {
  const before = again.ms;
  again.ms = 300;
  try {
    for (const writes of [false, true]) {
      line = "stalls";
      const home = await quitDuringTheDownload();
      line = "fails";
      t = await start(home);
      await until(async () => (await shown()).some(([author, status]) => author === "agent" && status === "error"));
      const lines = (await shown()).length;
      const tries = ranges.length;
      await until(() => ranges.length > tries + 1);
      expect((await shown()).length).toBe(lines); // nothing new in the chat meanwhile
      if (writes) {
        await t.host.call("messages.send", { chatId: t.mainChatId, text: "Hello?" });
        await until(async () => (await shown()).filter(([, status]) => status === "error").length === 2);
        await Bun.sleep(1000); // a try already on its way ends
        const then = ranges.length;
        await Bun.sleep(1500);
        expect(ranges.length).toBe(then);
        expect(await greeted()).toBe(false);
      } else {
        line = "works";
        await until(greeted);
        expect((await shown()).length).toBe(lines);
      }
      await t.stop();
    }
  } finally {
    again.ms = before;
  }
}, 120_000);
