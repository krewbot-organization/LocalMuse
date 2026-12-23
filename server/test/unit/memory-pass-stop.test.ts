// The memory pass at shutdown (memory/pass.ts): a pass still waiting on the model when the server stops writes nothing
// once it returns, and the shutdown waits for it before the database closes.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { kvGet, openDatabase } from "../../src/db/database.ts";
import { MemoryPass, PASS_CURSOR } from "../../src/memory/pass.ts";
import type { HiddenTurnResult } from "../../src/turns/turn-runner.ts";

test("a pass waiting on the model when it is stopped writes nothing and settles; nothing more is scheduled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-pass-stop-"));
  const db = openDatabase(join(dir, "test.sqlite"));
  try {
    const chats = new ChatStore(db, new EventHub(db));
    let answer!: (r: HiddenTurnResult) => void;
    let asked = 0;
    let wrote = 0;
    const pass = new MemoryPass({
      db,
      chats,
      wiki: { forgets: 0, pages: () => [], indexLines: () => [], read: () => "", update: async () => void wrote++ } as never,
      facts: {} as never,
      runHidden: () => (asked++, new Promise<HiddenTurnResult>((r) => (answer = r))),
      model: () => undefined,
      modelReady: () => true,
      timeZone: () => "UTC",
      busy: () => false,
      quietMs: 1,
    });
    const before = kvGet(db, PASS_CURSOR);
    chats.addMessage(chats.mainChatId(), "user", [{ type: "text", text: "my locker code changed to 4417" }]);

    const running = pass.run();
    await Bun.sleep(5);
    expect(asked).toBe(1);
    pass.stop();
    const answered = {
      ok: true,
      text: '[{"type":"fact","confidence":"high","text":"Locker code is 4417","quote":"my locker code changed to 4417","message_id":"x","page":"user.md"}]',
    };
    answer(answered as HiddenTurnResult);
    await pass.settled();
    await running;
    expect(wrote).toBe(0);
    expect(kvGet(db, PASS_CURSOR)).toBe(before);

    // Stopped: neither a schedule nor a run starts another pass.
    pass.schedule();
    await pass.run();
    await Bun.sleep(10);
    expect(asked).toBe(1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
