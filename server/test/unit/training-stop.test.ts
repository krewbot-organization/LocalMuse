// The question about a model that may train (runtime/training.ts) is looked at again once the list of models is there, and nobody
// waits for that: the server may have stopped by then.
import { expect, test } from "bun:test";
import { kvGet, openDatabase } from "../../src/db/database.ts";
import { Training } from "../../src/runtime/training.ts";

for (const stops of [false, true])
  test(stops ? "stopped while the list is on its way, it reads nothing any more" : "with the list there, it looks", async () => {
    const db = openDatabase(":memory:");
    const list = Promise.withResolvers<void>();
    let looked = 0;
    const training = new Training({
      db,
      now: () => 1,
      file: { value: {} },
      chats: { openCards: () => [] },
      connected: () => [],
      prepare: () => list.promise,
      provider: () => {
        looked++;
        kvGet(db, "model");
        return undefined;
      },
    } as unknown as ConstructorParameters<typeof Training>[0]);
    const check = training.check();
    if (stops) {
      training.stop();
      db.close();
    }
    list.resolve();
    await check;
    expect(looked > 0).toBe(!stops);
  });
