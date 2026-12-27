import { expect, test } from "bun:test";
import { TabQueue, TabWaitStopped } from "../../src/browser/tab-queue.ts";

const later = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("one page's actions run one at a time, in order; another page's run alongside", async () => {
  const q = new TabQueue();
  const log: string[] = [];
  const step = (tab: string, name: string, ms: number) =>
    q.run(tab, async () => {
      log.push(`${name} start`);
      await later(ms);
      log.push(`${name} end`);
      return name;
    });
  const results = await Promise.all([step("b1", "a", 300), step("b1", "b", 5), step("b2", "x", 10)]);
  expect(results).toEqual(["a", "b", "x"]);
  // b waits for a; x, on another page, doesn't.
  expect(log).toEqual(["a start", "x start", "x end", "a end", "b start", "b end"]);
});

test("a failed action doesn't hold up the next", async () => {
  const q = new TabQueue();
  const first = q.run("b1", async () => {
    throw new Error("no such element");
  });
  const second = q.run("b1", async () => "typed");
  await expect(first).rejects.toThrow("no such element");
  expect(await second).toBe("typed");
});

test("past a stuck action, the ones behind it still go one at a time", async () => {
  const q = new TabQueue(50, 5_000);
  void q.run("b1", () => new Promise<void>(() => {}));
  let running = 0;
  let most = 0;
  const step = () =>
    q.run("b1", async () => {
      most = Math.max(most, ++running);
      await later(30);
      running--;
    });
  const started = Date.now();
  await Promise.all([step(), step(), step()]);
  expect(most).toBe(1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(45 + 3 * 30 - 5);
});

test("waiting too long, an action does nothing and says to try again; the next still waits its turn", async () => {
  const q = new TabQueue(5_000, 300);
  let release!: () => void;
  let firstDone = false;
  const first = q.run("b1", () => new Promise<void>((r) => (release = r))).then(() => (firstDone = true));
  let ran = false;
  const gaveUp = q.run("b1", async () => {
    ran = true;
  });
  // The next one comes while the second waits: when the second gives up, it waits for the first, not for the second.
  await later(150);
  let ranAfterFirst: boolean | undefined;
  const next = q.run("b1", async () => {
    ranAfterFirst = firstDone;
  });
  await expect(gaveUp).rejects.toThrow("Make the same call again");
  expect(ran).toBe(false);
  await later(50);
  expect(ranAfterFirst).toBeUndefined();
  release();
  await first;
  await next;
  expect(ranAfterFirst).toBe(true);
});

test("a stopped wait passes its place on too", async () => {
  const q = new TabQueue();
  let release!: () => void;
  let firstDone = false;
  const first = q.run("b1", () => new Promise<void>((r) => (release = r))).then(() => (firstDone = true));
  const stop = new AbortController();
  const stopped = q.run("b1", async () => {}, stop.signal);
  let ranAfterFirst: boolean | undefined;
  const next = q.run("b1", async () => {
    ranAfterFirst = firstDone;
  });
  stop.abort();
  await expect(stopped).rejects.toBeInstanceOf(TabWaitStopped);
  await later(30);
  expect(ranAfterFirst).toBeUndefined();
  release();
  await first;
  await next;
  expect(ranAfterFirst).toBe(true);
});

test("while an action waits on the user, the page's next action runs; then it takes its turn again", async () => {
  const q = new TabQueue();
  const log: string[] = [];
  let answer!: () => void;
  const click = q.run("b1", async () => {
    log.push("click asks");
    await q.outside(
      () => new Promise<void>((r) => (answer = r)),
      () => true,
    );
    log.push("click again");
    await later(30);
    log.push("click done");
  });
  await later(10);
  const type = q.run("b1", async () => {
    log.push("type start");
    await later(30);
    log.push("type done");
  });
  await later(5);
  answer();
  await Promise.all([click, type]);
  // The typing ran during the wait, and the click came back only after it ended.
  expect(log).toEqual(["click asks", "type start", "type done", "click again", "click done"]);
});

test("Stop ends a wait at once, and the action never runs", async () => {
  const q = new TabQueue();
  let release!: () => void;
  const first = q.run("b1", () => new Promise<void>((r) => (release = r)));
  const stop = new AbortController();
  let ran = false;
  const waiting = q.run(
    "b1",
    async () => {
      ran = true;
    },
    stop.signal,
  );
  await later(10);
  stop.abort();
  await expect(waiting).rejects.toBeInstanceOf(TabWaitStopped);
  release();
  await first;
  expect(ran).toBe(false);
  // Already stopped: nothing is queued.
  await expect(q.run("b1", async () => {}, stop.signal)).rejects.toBeInstanceOf(TabWaitStopped);
});

test("an answer that ends the action (rejected, still pending) takes no turn again", async () => {
  const q = new TabQueue();
  let answer!: (status: string) => void;
  const click = q.run("b1", () =>
    q.outside(
      () => new Promise<string>((r) => (answer = r)),
      (status) => status === "approved",
    ),
  );
  await later(10);
  // A step that holds the page: the click's answer doesn't wait for it.
  let free!: () => void;
  const busy = q.run("b1", () => new Promise<void>((r) => (free = r)));
  await later(10);
  answer("rejected");
  expect(await click).toBe("rejected");
  free();
  await busy;
});

test("stopped during a wait on the user, the action doesn't take the page again", async () => {
  const q = new TabQueue();
  const stop = new AbortController();
  let answer!: () => void;
  let ranAgain = false;
  const click = q.run(
    "b1",
    async () => {
      await q.outside(
        () => new Promise<void>((r) => (answer = r)),
        () => true,
      );
      ranAgain = true;
    },
    stop.signal,
  );
  await later(10);
  stop.abort();
  answer();
  await expect(click).rejects.toBeInstanceOf(TabWaitStopped);
  expect(ranAgain).toBe(false);
  // Nothing holds the page.
  expect(await q.run("b1", async () => "free")).toBe("free");
});

test("the wait on the user gets the time the call has left, and so does taking the turn again", async () => {
  const q = new TabQueue(5_000, 5_000, 200);
  let given = 0;
  let free!: () => void;
  const click = q.run("b1", () =>
    q.outside(
      async (left) => {
        given = left;
        // Meanwhile another step takes the page and holds it past the call's time.
        void q.run("b1", () => new Promise<void>((r) => (free = r)));
        await later(50);
        return "approved";
      },
      () => true,
    ),
  );
  await expect(click).rejects.toThrow("Make the same call again");
  expect(given).toBeGreaterThan(150);
  expect(given).toBeLessThanOrEqual(200);
  free();
});

test("outside a running action (or after it ended), a wait on the user takes no turn", async () => {
  const q = new TabQueue();
  expect(
    await q.outside(
      async () => "answered",
      () => true,
    ),
  ).toBe("answered");
  let late!: () => Promise<string>;
  await q.run("b1", async () => {
    late = () =>
      q.outside(
        async () => "answered",
        () => true,
      );
  });
  expect(await late()).toBe("answered");
  // Nothing was left holding the page.
  const started = Date.now();
  await q.run("b1", async () => {});
  expect(Date.now() - started).toBeLessThan(100);
});
