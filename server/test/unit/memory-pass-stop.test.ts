// The memory passes at shutdown (memory/pass.ts, memory/night.ts): a pass still waiting on the model, or on the wiki,
// when the server stops writes nothing once it goes on, and nothing more starts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { kvGet, openDatabase } from "../../src/db/database.ts";
import { NIGHT_CURSOR, NightPass } from "../../src/memory/night.ts";
import { MemoryPass, PASS_CURSOR } from "../../src/memory/pass.ts";
import type { HiddenTurnResult } from "../../src/turns/turn-runner.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const said = "my locker code changed to 4417";

// Waits for the pass to reach the model, not for a fixed time (10 s at most).
async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("timed out");
}

function setup(stopWhile: "model" | "wiki") {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-pass-stop-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.sqlite"));
  const chats = new ChatStore(db, new EventHub(db));
  let answer!: (r: HiddenTurnResult) => void;
  const s = { asked: 0, wrote: 0, pass: undefined as unknown as MemoryPass, answer: (r: HiddenTurnResult) => answer(r) };
  const wiki = {
    forgets: 0,
    pages: () => [],
    indexLines: () => [],
    read: () => "",
    // A turn held the wiki's lock: the stop comes while the pass waits for it.
    update: async (change: (read: (page: string) => string) => unknown) => {
      if (stopWhile === "wiki") s.pass.stop();
      if (change(() => "")) s.wrote++;
    },
  };
  s.pass = new MemoryPass({
    db,
    chats,
    wiki: wiki as never,
    facts: {} as never,
    runHidden: () => (s.asked++, new Promise<HiddenTurnResult>((r) => (answer = r))),
    model: () => undefined,
    modelReady: () => true,
    timeZone: () => "UTC",
    busy: () => false,
    quietMs: 1,
  });
  const before = kvGet(db, PASS_CURSOR);
  const id = chats.addMessage(chats.mainChatId(), "user", [{ type: "text", text: said }]).id;
  const facts = [{ type: "fact", confidence: "high", text: "Locker code is 4417", quote: said, message_id: id, page: "USER.md" }];
  const reply = { ok: true, text: JSON.stringify(facts), toolCalls: [] } as unknown as HiddenTurnResult;
  return { db, s, before, reply };
}

test("stopped while the model answers: the pass writes nothing, settles, and nothing more is scheduled", async () => {
  const { db, s, before, reply } = setup("model");
  const running = s.pass.run();
  await until(() => s.asked === 1);
  s.pass.stop();
  s.answer(reply);
  await s.pass.settled();
  await running;
  expect(s.wrote).toBe(0);
  expect(kvGet(db, PASS_CURSOR)).toBe(before);

  s.pass.schedule();
  await s.pass.run();
  await Bun.sleep(10);
  expect(s.asked).toBe(1);
  db.close();
});

test("stopped while waiting for the wiki: nothing is written and the cursor stays", async () => {
  const { db, s, before, reply } = setup("wiki");
  const running = s.pass.run();
  await until(() => s.asked === 1);
  s.answer(reply);
  await running;
  expect(s.wrote).toBe(0);
  expect(kvGet(db, PASS_CURSOR)).toBe(before);
  db.close();
});

for (const stopWhile of ["model", "wiki"] as const)
  test(`the nightly pass, stopped while waiting on the ${stopWhile}: it writes nothing; stopped, it doesn't start`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "krewbot-night-stop-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "test.sqlite"));
    let answer!: (r: HiddenTurnResult) => void;
    let asked = 0;
    let wrote = 0;
    let expired = 0;
    const fact = { id: "f1", page: "USER.md", text: "Locker code is 4417", at: Date.now(), type: "fact", valid_until: null };
    const night: NightPass = new NightPass({
      db,
      wiki: {
        read: () => "",
        pagePaths: () => [],
        userLines: async () => new Set<string>(),
        update: async (change: (read: (page: string) => string) => unknown) => {
          if (stopWhile === "wiki") night.stop();
          if (change(() => "")) wrote++;
        },
      } as never,
      facts: { addedSince: () => [fact], due: () => [fact], setStatus: () => void expired++ } as never,
      runHidden: () => (asked++, new Promise<HiddenTurnResult>((r) => (answer = r))),
      model: () => undefined,
      modelReady: () => true,
      timeZone: () => "UTC",
      busy: () => false,
      chatId: () => "chat",
    });
    const before = kvGet(db, NIGHT_CURSOR);
    const running = night.run();
    await until(() => asked === 1);
    if (stopWhile === "model") night.stop();
    answer({ ok: true, text: JSON.stringify({ now: "- Locker code is 4417" }), toolCalls: [] } as unknown as HiddenTurnResult);
    await night.settled();
    expect(await running).toBe(false);
    expect(wrote).toBe(0);
    expect(expired).toBe(0);
    expect(kvGet(db, NIGHT_CURSOR)).toBe(before);
    expect(await night.run()).toBe(false);
    expect(asked).toBe(1);
    db.close();
  });
