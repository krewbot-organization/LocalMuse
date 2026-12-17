import { omlxOverlap } from "../../src/runtime/local/pressure.ts";
// D87: a person's turn stops background calls that are still reading their prompt; they wait again (ahead of the
// other background calls) and go on from what the engine kept, on the same stream. Never a call that's writing; never
// again before it read further; nothing stuck (the stress test at the end).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGate, readingProgress } from "../../src/runtime/local/gate.ts";

interface Seen {
  tag: string;
  from: number;
  stopped?: number;
  done?: boolean;
}

/**
 * An engine shaped as llama-server: it reads a prompt (`total` tokens) in batches of `batch` every `batchMs`, with a
 * prompt_progress event after each, stops when its request is dropped and keeps the batches it finished, then writes
 * three tokens and the end. Non-streamed calls answer once read. `single`: shaped as lamq instead, it serves one request
 * at a time (503 while busy, a dropped one included until its batch ends) and says nothing while it reads.
 */
function engine(o: { batch?: number; batchMs?: number; single?: boolean; snapshot?: () => Promise<void> } = {}) {
  const batch = o.batch ?? 100;
  const batchMs = o.batchMs ?? 30;
  const kept = new Map<string, number>();
  const seen: Seen[] = [];
  const enc = new TextEncoder();
  const ev = (x: unknown) => enc.encode(`data: ${JSON.stringify(x)}\n\n`);
  let busy = false;
  let refused = 0;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/tokenize") return Response.json({ count: 100 });
      if (new URL(req.url).pathname.startsWith("/slots/")) {
        await o.snapshot?.();
        return Response.json({});
      }
      const body = (await req.json()) as { tag: string; total: number; stream?: boolean; writeMs?: number };
      if (o.single && busy) {
        refused++;
        return Response.json({ error: { message: "model is busy", type: "server_overloaded" } }, { status: 503 });
      }
      busy = true;
      const entry: Seen = { tag: body.tag, from: kept.get(body.tag) ?? 0 };
      seen.push(entry);
      const readAll = async (step: (processed: number) => void): Promise<boolean> => {
        let processed = entry.from;
        while (processed < body.total) {
          await Bun.sleep(batchMs);
          if (req.signal.aborted) {
            kept.set(body.tag, processed);
            entry.stopped = processed;
            busy = false;
            return false;
          }
          processed = Math.min(body.total, processed + batch);
          step(processed);
        }
        kept.set(body.tag, body.total);
        return true;
      };
      if (!body.stream) {
        if (!(await readAll(() => {}))) return new Response(null, { status: 499 });
        entry.done = true;
        busy = false;
        return Response.json({ choices: [{ message: { role: "assistant", content: `${body.tag}!` }, finish_reason: "stop" }] });
      }
      return new Response(
        new ReadableStream({
          async start(c) {
            const safe = (x: Uint8Array) => {
              try {
                c.enqueue(x);
              } catch {
                // The caller went away: nothing to write to.
              }
            };
            if (!o.single) safe(ev({ choices: [{ index: 0, delta: { role: "assistant", content: null } }] }));
            const read = await readAll(
              (processed) =>
                o.single ||
                safe(
                  ev({
                    choices: [{ index: 0, delta: { role: "assistant", content: null } }],
                    prompt_progress: { total: body.total, processed },
                  }),
                ),
            );
            if (!read) {
              try {
                c.close();
              } catch {
                // The caller went away: nothing to write to.
              }
              return;
            }
            for (let i = 0; i < 3; i++) {
              await Bun.sleep(body.writeMs ?? 5);
              // Dropped after it read everything, before or while it writes: it stops, as engines do.
              if (req.signal.aborted) {
                busy = false;
                try {
                  c.close();
                } catch {
                  // The caller went away: nothing to write to.
                }
                return;
              }
              safe(ev({ choices: [{ index: 0, delta: { content: `${body.tag}-${i} ` } }] }));
            }
            safe(ev({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
            safe(enc.encode("data: [DONE]\n\n"));
            entry.done = true;
            busy = false;
            try {
              c.close();
            } catch {
              // The caller went away: nothing to write to.
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { server, seen, refused: () => refused, url: `http://127.0.0.1:${server.port}` };
}

function gateOn(url: string, slots: number, mlx = false, overlap?: () => boolean) {
  const target = { url, key: "k", slots, ...(mlx ? { omlx: { id: "q", publicId: "m", context: 65536 } } : {}) };
  const waits: Array<[string | undefined, boolean]> = [];
  const gate = new LocalGate({
    omlxOverlap: overlap,
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: (s) => !!s?.startsWith("p"),
    activity: (s, w) => void waits.push([s, w]),
    slotsDir: mkdtempSync(join(tmpdir(), "lm-giveway-")),
    used() {},
  });
  const call = (session: string, tag: string, total: number, extra: Record<string, unknown> = {}, signal?: AbortSignal) =>
    gate.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        headers: { "x-opencode-session": session },
        body: JSON.stringify({ tag, total, stream: true, ...extra }),
        ...(signal ? { signal } : {}),
      }),
      "/v1/chat/completions",
    );
  return { gate, call, waits };
}

/** The text a streamed answer wrote, and whether it ended properly. */
async function answer(res: Response | Promise<Response>) {
  const text = await (await res).text();
  const content = [...text.matchAll(/"content":"([^"]*)"/g)].map((m) => m[1]).join("");
  return { content, ended: text.trimEnd().endsWith("data: [DONE]"), text };
}

const timed = async <T>(p: Promise<T>) => {
  const t0 = Date.now();
  const v = await p;
  return { v, ms: Date.now() - t0 };
};

test("foreground work waits for a yielding worker's slot snapshot before reusing that slot", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let snapshots = 0;
  const e = engine({
    snapshot: async () => {
      snapshots++;
      started.resolve();
      await finish.promise;
    },
  });
  const { call, gate } = gateOn(e.url, 1);
  try {
    await answer(call("p1", "seed", 100));
    const worker = answer(call("worker", "worker", 100));
    await started.promise;
    const person = answer(call("p2", "person", 100));
    for (let i = 0; i < 100 && !gate.state().queued && snapshots === 1; i++) await Bun.sleep(5);
    const during = { snapshots, ...gate.state() };
    finish.resolve();
    expect((await Promise.all([person, worker])).every((r) => r.ended)).toBe(true);
    expect(during).toMatchObject({ snapshots: 1, slotsBusy: 1, queued: 1 });
    expect(e.seen.map((s) => s.tag)).toEqual(["seed", "person", "worker"]);
    expect(gate.busy).toBe(false);
  } finally {
    finish.resolve();
    e.server.stop(true);
  }
});

for (const via of ["request", "reader"])
  test(`a resumed worker cancelled via ${via} cannot release a pending snapshot or start again`, async () => {
    const saving = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    let calls = 0;
    const e = engine({
      snapshot: async () => {
        if (++calls === 2) {
          saving.resolve();
          await finish.promise;
        }
      },
    });
    const { gate, call } = gateOn(e.url, 1);
    const abort = new AbortController();
    try {
      const reader = (await call("worker", "worker", 3000, {}, abort.signal)).body!.getReader();
      await reader.read();
      const drain = (async () => {
        try {
          while (!(await reader.read()).done) {
            // Consume progress until cancellation.
          }
        } catch {
          /* cancelled */
        }
      })();
      await answer(call("p1", "one", 100));
      await saving.promise;
      if (via === "request") abort.abort();
      else await reader.cancel();
      const second = answer(call("p2", "two", 100));
      for (let i = 0; i < 100 && !gate.state().queued && calls === 2; i++) await Bun.sleep(5);
      const during = { calls, ...gate.state() };
      finish.resolve();
      expect((await second).ended).toBe(true);
      await drain;
      expect(during).toMatchObject({ calls: 2, queued: 1, slotsBusy: 1 });
      expect(e.seen.map((s) => s.tag)).toEqual(["worker", "one", "two"]);
      expect(gate.busy).toBe(false);
    } finally {
      finish.resolve();
      e.server.stop(true);
    }
  });

test("reading progress: an event that only reports reading, and one that carries anything else", () => {
  const p = (x: unknown) => `data: ${JSON.stringify(x)}`;
  expect(readingProgress(p({ choices: [{ delta: { role: "assistant", content: null } }], prompt_progress: { processed: 2048 } }))).toBe(
    2048,
  );
  expect(readingProgress(p({ choices: [{ delta: { role: "assistant", content: null } }] }))).toBe(-1);
  expect(readingProgress(p({ choices: [{ delta: { content: "Hi" } }] }))).toBeUndefined();
  expect(readingProgress(p({ choices: [{ delta: { reasoning_content: "hm" } }] }))).toBeUndefined();
  expect(readingProgress(p({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }))).toBeUndefined();
  expect(readingProgress(p({ choices: [{ delta: {}, finish_reason: "stop" }] }))).toBeUndefined();
  expect(readingProgress("data: [DONE]")).toBeUndefined();
  expect(readingProgress("data: {not json")).toBeUndefined();
});

for (const slots of [1, 2])
  test(`${slots} slot${slots > 1 ? "s" : ""}: a background call reading its prompt gives way to the person, then goes on from what it read, on the same stream`, async () => {
    const e = engine();
    const { gate, call, waits } = gateOn(e.url, slots);
    try {
      // 30 batches of 30 ms: ~0.9 s of reading.
      const bg = answer(call("worker", "bg", 3000));
      await Bun.sleep(300);
      const person = await timed(answer(call("person", "p", 100)));
      // Not behind the whole read: within a batch or two.
      expect(person.ms).toBeLessThan(400);
      expect(person.v).toMatchObject({ content: "p-0 p-1 p-2 ", ended: true });
      const b = await bg;
      // The background call wrote its answer once, and ended.
      expect(b).toMatchObject({ content: "bg-0 bg-1 bg-2 ", ended: true });
      const runs = e.seen.filter((s) => s.tag === "bg");
      expect(runs.length).toBe(2);
      // Sent again, it started where the engine stopped: nothing read twice but the batch in progress.
      expect(runs[1]!.from).toBe(runs[0]!.stopped!);
      expect(runs[1]!.from).toBeGreaterThan(0);
      // Waiting again isn't silence.
      expect(waits.filter(([s, w]) => s === "worker" && w).length).toBeGreaterThanOrEqual(2);
      expect(gate.busy).toBe(false);
    } finally {
      e.server.stop(true);
    }
  }, 20_000);

test("a background call that started writing is never stopped", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 1);
  try {
    // Short read, slow writing: it's writing when the person comes.
    const bg = answer(call("worker", "bg", 100, { writeMs: 200 }));
    // Read after 30 ms, its first token at 230 ms.
    await Bun.sleep(300);
    const person = answer(call("person", "p", 100));
    expect((await bg).content).toBe("bg-0 bg-1 bg-2 ");
    expect((await person).content).toBe("p-0 p-1 p-2 ");
    expect(e.seen.filter((s) => s.tag === "bg").length).toBe(1);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
}, 20_000);

test("the person's own background call (its chat's summary, read ahead) isn't stopped by its own turn", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 2);
  try {
    // Same session as the person's turn: another person-named session would stop it.
    const own = answer(call("person", "own", 1000));
    await Bun.sleep(100);
    await answer(call("person", "p", 100));
    expect((await own).ended).toBe(true);
    expect(e.seen.filter((s) => s.tag === "own").length).toBe(1);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
}, 20_000);

test("stopped again only after reading further: a person writing turn after turn can't keep a background call from finishing", async () => {
  const e = engine({ batch: 100, batchMs: 40 });
  const { gate, call } = gateOn(e.url, 1);
  try {
    const bg = answer(call("worker", "bg", 2000));
    // A person's call every 25 ms, shorter than a batch, 30 times.
    const people: Array<Promise<unknown>> = [];
    for (let i = 0; i < 30; i++) {
      await Bun.sleep(25);
      people.push(answer(call(`p${i % 3}`, `p${i}`, 10)));
    }
    await Promise.all(people);
    const b = await bg;
    expect(b).toMatchObject({ content: "bg-0 bg-1 bg-2 ", ended: true });
    // Each time it went on, it had read further than where it was stopped the time before.
    const runs = e.seen.filter((s) => s.tag === "bg");
    for (let i = 1; i < runs.length; i++) expect(runs[i]!.from).toBeGreaterThanOrEqual(runs[i - 1]!.from);
    for (let i = 2; i < runs.length; i++) expect(runs[i]!.from).toBeGreaterThan(runs[i - 2]!.from);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
}, 30_000);

test("a non-streamed background call stopped while reading is sent again and answers once", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 1);
  try {
    const bg = call("worker", "bg", 1500, { stream: false }).then((r) => r.json());
    await Bun.sleep(200);
    await answer(call("person", "p", 100));
    expect(await bg).toMatchObject({ choices: [{ message: { content: "bg!" } }] });
    expect(e.seen.filter((s) => s.tag === "bg").length).toBe(2);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
}, 20_000);

test("a stopped call whose caller goes away while it waits again frees everything", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 1);
  try {
    const caller = new AbortController();
    const bg = call("worker", "bg", 3000, {}, caller.signal).then(
      (r) => r.text().catch(() => "gone"),
      () => "gone",
    );
    await Bun.sleep(200);
    // The person's long call holds the only slot while the worker waits again; then the worker's caller goes.
    const person = answer(call("person", "p", 600));
    await Bun.sleep(100);
    caller.abort();
    await bg;
    expect((await person).ended).toBe(true);
    await Bun.sleep(100);
    expect(gate.busy).toBe(false);
    // And the next call runs at once.
    expect((await answer(call("person", "p2", 50))).ended).toBe(true);
  } finally {
    e.server.stop(true);
  }
}, 20_000);

for (const slots of [1, 2])
  test(`no deadlock (${slots} slot${slots > 1 ? "s" : ""}): many people and background calls at random times all finish, each answer once`, async () => {
    const e = engine({ batch: 100, batchMs: 15 });
    const { gate, call } = gateOn(e.url, slots);
    let seed = 7 + slots;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    try {
      const calls: Array<Promise<{ tag: string; content: string; ended: boolean } | { tag: string; json: any }>> = [];
      for (let i = 0; i < 40; i++) {
        await Bun.sleep(Math.floor(rnd() * 40));
        const person = rnd() < 0.4;
        const session = person ? `p${Math.floor(rnd() * 3)}` : `w${Math.floor(rnd() * 4)}`;
        const tag = `t${i}`;
        const total = person ? 100 + Math.floor(rnd() * 300) : 300 + Math.floor(rnd() * 2000);
        const streamed = rnd() < 0.85;
        calls.push(
          streamed
            ? answer(call(session, tag, total)).then((a) => ({ tag, ...a }))
            : call(session, tag, total, { stream: false })
                .then((r) => r.json())
                .then((json) => ({ tag, json })),
        );
      }
      const all = await Promise.race([
        Promise.all(calls),
        Bun.sleep(25_000).then(() => {
          throw new Error("stuck: not every call finished");
        }),
      ]);
      for (const r of all) {
        if ("json" in r) expect(r.json.choices[0].message.content).toBe(`${r.tag}!`);
        else expect(r).toMatchObject({ content: `${r.tag}-0 ${r.tag}-1 ${r.tag}-2 `, ended: true });
      }
      // Every call was answered by the engine exactly once.
      for (const r of all) expect(e.seen.filter((s) => s.tag === r.tag && s.done).length).toBe(1);
      expect(gate.busy).toBe(false);
    } finally {
      e.server.stop(true);
    }
  }, 40_000);

test("an engine that serves one request at a time (lamq): the person waits out its stopping, never sees busy", async () => {
  const e = engine({ single: true, batch: 100, batchMs: 40 });
  try {
    const { gate, call } = gateOn(e.url, 1);
    const bg = answer(call("worker", "bg", 2000));
    await Bun.sleep(170);
    const t0 = Date.now();
    const person = await answer(call("person", "p", 100));
    const personMs = Date.now() - t0;
    const worker = await bg;
    expect(person).toMatchObject({ content: "p-0 p-1 p-2 ", ended: true });
    expect(worker).toMatchObject({ content: "bg-0 bg-1 bg-2 ", ended: true });
    // The worker's batch under way, then the person's read (40 ms) and writing.
    expect(personMs).toBeLessThan(400);
    const runs = e.seen.filter((x) => x.tag === "bg");
    expect(runs.length).toBe(2);
    expect(runs[1]!.from).toBe(runs[0]!.stopped!);
    expect(runs[1]!.from).toBeGreaterThan(0);
    // The engine was still ending the worker's batch when the person's call came: waited out, not passed on.
    expect(e.refused()).toBeGreaterThanOrEqual(1);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
});

test("two oMLX slots leave room for a person when two workers want to write", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 2, true);
  try {
    const a = answer(call("worker1", "a", 100, { writeMs: 150 }));
    await Bun.sleep(255);
    const b = answer(call("worker2", "b", 100));
    await Bun.sleep(25);
    expect(gate.state()).toMatchObject({ queued: 1, slotsBusy: 1 });
    const person = await answer(call("person", "p", 100));
    expect(person.ended).toBe(true);
    expect(e.seen.map((s) => s.tag)).toEqual(["a", "p"]);
    expect((await Promise.all([a, b])).every((r) => r.ended)).toBe(true);
    expect(e.seen.map((s) => s.tag)).toEqual(["a", "p", "b"]);
  } finally {
    e.server.stop(true);
  }
});

test("32–47 GB overlap requires a fresh normal reading after the last warning, including an unreadable level", () => {
  let level: number | undefined = 1,
    time = 0;
  const allow = omlxOverlap(
    32,
    () => level,
    () => time,
  )!;
  for (let gb = 32; gb < 48; gb++) {
    expect(omlxOverlap(gb, () => 2)!()).toBe(false);
    expect(omlxOverlap(gb, () => 1)!()).toBe(true);
  }
  expect(omlxOverlap(31)).toBeUndefined();
  expect(omlxOverlap(48)).toBeUndefined();
  expect(allow()).toBe(true);
  for (const warning of [2, 4, undefined]) {
    level = warning;
    expect(allow()).toBe(false);
    time += 9999;
    level = 1;
    expect(allow()).toBe(false);
  }
  time++;
  expect(allow()).toBe(true);
});

test("pressure drains both oMLX streams, then admits one at a time even if slot zero finished first", async () => {
  const e = engine();
  let allow = true;
  const { gate, call } = gateOn(e.url, 2, true, () => allow);
  try {
    const a = answer(call("p1", "one", 100, { writeMs: 60 }));
    const b = answer(call("p2", "two", 100, { writeMs: 180 }));
    for (let i = 0; i < 100 && e.seen.length < 2; i++) await Bun.sleep(5);
    expect(gate.state().slotsBusy).toBe(2);
    allow = false;
    const c = answer(call("p3", "three", 100, { writeMs: 60 }));
    const d = answer(call("p4", "four", 100));
    expect((await a).ended).toBe(true);
    expect(gate.state()).toMatchObject({ slotsBusy: 1, queued: 2 });
    expect(e.seen.length).toBe(2);
    expect((await b).ended).toBe(true);
    expect(gate.state()).toMatchObject({ slotsBusy: 1, queued: 1 });
    expect((await Promise.all([c, d])).every((r) => r.ended)).toBe(true);
    expect(e.seen.map((s) => s.tag)).toEqual(["one", "two", "three", "four"]);
  } finally {
    e.server.stop(true);
  }
});

test("long oMLX history waits for a short request, then releases both slots to short requests", async () => {
  const e = engine();
  const { gate, call } = gateOn(e.url, 2, true, () => true);
  gate["d"].omlxSerialBytes = 32768;
  try {
    const short = {
      writeMs: 90,
      messages: [
        { role: "system", content: "s".repeat(33000) },
        { role: "user", content: "hi" },
      ],
    };
    const long = {
      writeMs: 90,
      messages: [
        { role: "user", content: "x".repeat(17000) },
        { role: "tool", content: "y".repeat(17000) },
      ],
    };
    const first = answer(call("p1", "one", 100, short));
    for (let i = 0; i < 100 && !e.seen.length; i++) await Bun.sleep(5);
    const second = answer(call("p2", "two", 100, long));
    const a = answer(call("p3", "three", 100, short));
    const b = answer(call("p4", "four", 100, short));
    for (let i = 0; i < 100 && gate.state().queued < 3; i++) await Bun.sleep(5);
    expect(gate.state()).toMatchObject({ slotsBusy: 1, queued: 3 });
    expect((await first).ended).toBe(true);
    expect(gate.state()).toMatchObject({ slotsBusy: 1, queued: 2 });
    expect((await second).ended).toBe(true);
    expect(gate.state()).toMatchObject({ slotsBusy: 2, queued: 0 });
    expect((await Promise.all([a, b])).every((r) => r.ended)).toBe(true);
    expect(gate.busy).toBe(false);
  } finally {
    e.server.stop(true);
  }
});

test("foreground work waits for a yielding worker's slot snapshot before reusing that slot", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let snapshots = 0;
  const e = engine({
    snapshot: async () => {
      snapshots++;
      started.resolve();
      await finish.promise;
    },
  });
  const { call, gate } = gateOn(e.url, 1);
  try {
    await answer(call("p1", "seed", 100));
    const worker = answer(call("worker", "worker", 100));
    await started.promise;
    const person = answer(call("p2", "person", 100));
    for (let i = 0; i < 100 && !gate.state().queued && snapshots === 1; i++) await Bun.sleep(5);
    const during = { snapshots, ...gate.state() };
    finish.resolve();
    expect((await Promise.all([person, worker])).every((r) => r.ended)).toBe(true);
    expect(during).toMatchObject({ snapshots: 1, slotsBusy: 1, queued: 1 });
    expect(e.seen.map((s) => s.tag)).toEqual(["seed", "person", "worker"]);
    expect(gate.busy).toBe(false);
  } finally {
    finish.resolve();
    e.server.stop(true);
  }
});

for (const via of ["request", "reader"])
  test(`a resumed worker cancelled via ${via} cannot release a pending snapshot or start again`, async () => {
    const saving = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    let calls = 0;
    const e = engine({
      snapshot: async () => {
        if (++calls === 2) {
          saving.resolve();
          await finish.promise;
        }
      },
    });
    const { gate, call } = gateOn(e.url, 1);
    const abort = new AbortController();
    try {
      const reader = (await call("worker", "worker", 3000, {}, abort.signal)).body!.getReader();
      await reader.read();
      const drain = (async () => {
        try {
          while (!(await reader.read()).done) {
            // Consume progress until cancellation.
          }
        } catch {
          /* cancelled */
        }
      })();
      await answer(call("p1", "one", 100));
      await saving.promise;
      if (via === "request") abort.abort();
      else await reader.cancel();
      const second = answer(call("p2", "two", 100));
      for (let i = 0; i < 100 && !gate.state().queued && calls === 2; i++) await Bun.sleep(5);
      const during = { calls, ...gate.state() };
      finish.resolve();
      expect((await second).ended).toBe(true);
      await drain;
      expect(during).toMatchObject({ calls: 2, queued: 1, slotsBusy: 1 });
      expect(e.seen.map((s) => s.tag)).toEqual(["worker", "one", "two"]);
      expect(gate.busy).toBe(false);
    } finally {
      finish.resolve();
      e.server.stop(true);
    }
  });
