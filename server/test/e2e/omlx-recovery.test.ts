import { omlxOverlap } from "../../src/runtime/local/pressure.ts";
import { buildSeed } from "../../src/turns/seed.ts";
import { MEMORY } from "../../src/memory/wiki.ts";
import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const withPython = test.skipIf(!existsSync("/usr/bin/python3"));

async function fixture(oneWindow = false, context = 65536, memoryGB = context === 49_152 ? 32 : 64) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let manifest = JSON.stringify({ schema: 1, serial: 1, channel: "dev", models: [], tiers: [] });
  const files = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return new Response(req.url.endsWith(".sig") ? sign(null, Buffer.from(manifest), privateKey).toString("base64") : manifest);
    },
  });
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = files.url + "manifest.json";
  process.env.KREWBOT_UPDATE_CHANNEL = "dev";
  const runtime = mkdtempSync(join(tmpdir(), "kb-omlx-"));
  symlinkSync("/usr/bin/python3", join(runtime, "python3"));
  copyFileSync(join(import.meta.dir, "../support/fake-omlx.py"), join(runtime, "omlx"));
  const start = () =>
    startTestServer({
      home: join(runtime, "test-home"),
      configureModel: false,
      sandbox: false,
      localModel: {
        hardware: {
          appleSilicon: true,
          macOS: "15.0",
          memoryGB,
          gpuLimitBytes: (oneWindow ? 2 : memoryGB < 48 ? (memoryGB * 2) / 3 : 48) * 2 ** 30,
        },
        omlxBinary: join(runtime, "omlx"),
        manifestKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
      },
    });
  let t = await start();
  const stop = async () => {
    await t.stop();
    files.stop(true);
    rmSync(runtime, { recursive: true, force: true });
    delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
    delete process.env.KREWBOT_UPDATE_CHANNEL;
  };
  try {
    const dir = join(t.dirs.dataDir, "models");
    const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
    const file = "unrelated-name.tar";
    const dest = join(dir, "omlx", file, "weights");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "tokenizer.py"), "reviewed");
    const shard = join(dest, "model.safetensors");
    writeFileSync(shard, "original");
    expect(Bun.spawnSync(["/usr/bin/tar", "-cf", join(dir, file), "-C", dest, "tokenizer.py", "model.safetensors"]).exitCode).toBe(0);
    const bytes = readFileSync(join(dir, file));
    const model = {
      id: memoryGB === 32 ? "qwen4-35b-a3b-oq2-5e-mtp" : "app-model",
      name: "App model",
      engine: "omlx",
      file,
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      treeSha256: sha(
        JSON.stringify([
          ["model.safetensors", sha("original")],
          ["tokenizer.py", sha("reviewed")],
        ]),
      ),
      minApp: "1.0.0",
      slots: memoryGB < 48 ? 2 : 1,
      slotsByMemory: memoryGB < 48 ? undefined : [{ minMemoryGB: oneWindow ? 96 : 64, slots: 2 }],
      minMemoryGB: Math.min(48, memoryGB),
      maxContext: context,
      trustRemoteCode: true,
    };
    const list = {
      schema: 1,
      serial: 2,
      channel: "dev",
      models: [model],
      tiers: [{ minMemoryGB: model.minMemoryGB, model: model.id }],
      recommended: [{ minMemoryGB: model.minMemoryGB, model: model.id, context }],
    };
    manifest = JSON.stringify(list);
    writeFileSync(join(dest, ".krewbot-sha256"), model.sha256);
    writeFileSync(join(dest, "extra.py"), "unexpected");
    writeFileSync(join(dest, "tokenizer.py"), "changed");
    const local = t.app.services.localModel;
    await local.refreshList();
    await t.host.call("settings.setModel", { provider: "mac-local" });
    const target = await local.ready();
    expect(target.omlx?.context).toBe(context);
    expect(readFileSync(join(dir, "slots", "omlx", "cache", "window"), "utf8")).toBe(String(context));
    expect(target.omlx?.id).toBe("weights");
    expect(readFileSync(join(dir, "slots", "omlx", "cache", "guard"), "utf8")).toBe(memoryGB === 32 ? "safe" : "default");
    expect(existsSync(join(dir, file))).toBe(false);
    expect(local.info().models.find((m) => m.id === model.id)?.downloaded).toBe(true);
    expect(readFileSync(join(dir, "slots", "omlx", "cache", "concurrency"), "utf8")).toBe(String(target.slots));
    expect(target.slots).toBe(oneWindow ? 1 : 2);
    expect(existsSync(join(dest, "extra.py"))).toBe(false);
    expect(local.info().contexts?.find((c) => c.tokens === 131072)?.fits).toBe(false);
    return {
      t,
      dir,
      local,
      target,
      file,
      model,
      bytes,
      dest,
      shard,
      stop,
      restart: async () => {
        await t.stop();
        t = await start();
        return t;
      },
      offerWindows: () => {
        manifest = JSON.stringify({
          ...list,
          serial: 3,
          models: [
            {
              ...model,
              slots: 1,
              maxContext: 65536,
              slotsByMemory: [{ minMemoryGB: 33, slots: 2 }],
              slotsByContext: [
                { context: 49152, slots: 2 },
                { context: 65536, slots: 1 },
              ],
            },
          ],
          recommended: [{ minMemoryGB: 32, model: model.id, context: 65536 }],
        });
      },
      setSlots: (slots: number, serial: number) => {
        manifest = JSON.stringify({ ...list, serial, models: [{ ...model, slotsByMemory: [{ minMemoryGB: 64, slots }] }] });
      },
      revoke: () => {
        manifest = JSON.stringify({ ...list, serial: 3, revoked: [model.sha256] });
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

withPython(
  "Advanced can switch a running two-slot model to 48K",
  async () => {
    const f = await fixture();
    try {
      await f.t.host.call("localModel.setContext", { tokens: 49_152 });
      await waitFor(() => f.t.app.services.settings.file.value.localModel?.context === 49_152);
      const target = await f.local.ready();
      expect([target.slots, target.omlx?.context]).toEqual([2, 49_152]);
      expect(f.local.info().mode).toBe("advanced");
    } finally {
      await f.stop();
    }
  },
  60_000,
);

withPython(
  "a signed 48K recommendation reaches both oMLX slots and survives restart",
  async () => {
    const f = await fixture(false, 49_152);
    try {
      expect(f.target.slots).toBe(2);
      expect(f.local.info().contexts?.find((c) => c.tokens === 49_152)?.fits).toBe(true);
      await expect(f.t.host.call("localModel.setContext", { tokens: 65_536 })).rejects.toThrow();
      const restarted = await f.restart();
      const target = await restarted.app.services.localModel.ready();
      expect([target.slots, target.omlx?.context]).toEqual([2, 49_152]);
    } finally {
      await f.stop();
    }
  },
  60_000,
);

for (const memoryGB of [32, 36, 47])
  withPython(
    `${memoryGB} GB oMLX queues the second chat under pressure and resumes it without reloading or stopping the first`,
    async () => {
      const f = await fixture(false, 49_152, memoryGB);
      const marker = (name: string) => join(f.dir, "slots", "omlx", "cache", name);
      const gate = f.local.gate;
      try {
        expect(gate["d"].omlxOverlap).toBeDefined();
        let level = 2,
          now = 0;
        gate["d"].omlxOverlap = omlxOverlap(
          memoryGB,
          () => level,
          () => now,
        );
        writeFileSync(marker("refused"), "");
        writeFileSync(marker("hold"), "");
        const { chat } = await f.t.host.call("chats.create", { title: "Waiting" });
        const first = f.t.ask(f.t.mainChatId, "hold-slot one");
        await waitFor(() => gate.running);
        const second = f.t.ask(chat.id, "hold-slot two");
        try {
          await waitFor(() => f.t.app.services.chats.get(chat.id).modelWait === "queued");
          expect(gate.state()).toMatchObject({ slotsBusy: 1, queued: 1 });
          level = 1;
          now = 10_000;
          await waitFor(() => gate.state().slotsBusy === 2);
          expect(await f.local.ready()).toBe(f.target);
        } finally {
          rmSync(marker("hold"), { force: true });
          expect((await Promise.all([first, second])).map(textOf)).toEqual(["Recovered.", "Recovered."]);
        }
      } finally {
        await f.stop();
      }
    },
    60_000,
  );

withPython(
  "signed MLX model, file repair, one prefill refusal, recovery and withdrawal through Run on this Mac",
  async () => {
    const f = await fixture();
    let { t } = f;
    const { dir, local, target, file, model, bytes, dest, shard } = f;
    try {
      const stages = new Set<string>();
      const off = t.host.onEvent((e) => {
        if (e.type === "chat.upserted" && e.chat.id === t.mainChatId && e.chat.modelWait) stages.add(e.chat.modelWait);
      });
      const reply = await t.ask(t.mainChatId, "say hello").finally(off);
      expect(stages.has("prefill")).toBe(true);
      expect(stages.has("recovering")).toBe(true);
      const session = t.app.services.chats.engineSession(t.mainChatId, "opencode")!;
      expect(local.gate.lastReuse(session)).toEqual({ matched: 3000, prompt: 4000 });
      expect(local.gate.cached(session)).toBeUndefined();
      expect(JSON.stringify(local.gate.lastRequest(session)?.messages)).not.toContain("say hello");
      expect(textOf(reply)).toBe("Recovered.");
      expect((await local.ready()).key).not.toBe(target.key);
      expect((await t.host.call("server.info", {})).localModel?.recommended).toBe(model.id);
      // A verified tree survives removal of the archives. A leftover tar from an old install is discarded.
      writeFileSync(join(dir, file), "bad backup");
      t = await f.restart();
      const reopened = t.app.services.localModel;
      expect((await t.host.call("server.info", {})).localModel?.recommended).toBe(model.id);
      const waitForPreload = async () => {
        for (let i = 0; i < 200 && reopened.info().state !== "ready"; i++) await Bun.sleep(25);
        expect(reopened.info().state).toBe("ready");
      };
      await waitForPreload();
      expect(existsSync(join(dir, file))).toBe(false);
      const cache = join(dir, "slots", "omlx", "cache");
      expect(existsSync(join(cache, "warmed"))).toBe(true);
      expect(existsSync(join(cache, "hydrated"))).toBe(true);
      expect(existsSync(join(cache, "branched"))).toBe(true);
      expect(reopened.gate.lastReuse(session)).toBeUndefined();
      expect(reopened.gate.cached(session)).toBeUndefined();
      const originalKey = (await reopened.ready()).key;
      writeFileSync(join(cache, "crash-before-output"), "");
      expect(textOf(await t.ask(t.mainChatId, "say hello after recovery"))).toBe("Recovered.");
      expect((await reopened.ready()).key).not.toBe(originalKey);
      expect((await reopened.ready()).omlx?.publicId).toBe(model.id);
      await t.host.call("settings.setModel", { provider: "mac-local", model: model.id });
      expect((await t.host.call("server.info", {})).localModel?.mode).toBe("advanced");
      writeFileSync(join(cache, "cache-miss"), "");
      expect(textOf(await t.ask(t.mainChatId, "say hello again"))).toBe("Recovered.");
      const resumed = t.app.services.chats.engineSession(t.mainChatId, "opencode")!;
      expect(reopened.gate.cached(resumed)).toBe(false);
      rmSync(join(cache, "cache-miss"));
      await t.host.call("localModel.setKeepLoaded", { on: false });
      t = await f.restart();
      const last = t.app.services.localModel;
      expect(last.info().state).toBe("idle");
      await t.host.call("localModel.setKeepLoaded", { on: true });
      const [a, b] = await Promise.all([last.ready(), last.ready()]);
      expect(a.key).toBe(b.key);
      // HTTP success can precede a prefill refusal. Recover once, but never replay a tool call.
      writeFileSync(join(cache, "stream-refusal"), "");
      expect(textOf(await t.ask(t.mainChatId, "say hello after refusal"))).toBe("Recovered.");
      const renewed = await last.ready();
      expect(renewed.key).not.toBe(a.key);
      writeFileSync(join(cache, "tool-before-eof"), "");
      const path = "/v1/chat/completions";
      const stream = await last.gate.handle(
        new Request("http://localhost" + path, {
          method: "POST",
          body: JSON.stringify({ stream: true, model: model.id, messages: [{ role: "user", content: "test" }] }),
        }),
        path,
      );
      const output = await stream.text();
      expect(output).toContain("already-started");
      expect(output).not.toContain("Recovered.");
      expect((await last.ready()).key).toBe(renewed.key);
      last.unload();
      writeFileSync(join(dest, "tokenizer.py"), "tampered");
      await expect(last.ready()).rejects.toThrow("damaged");
      expect(existsSync(join(dir, file))).toBe(false);
      writeFileSync(join(dir, file), bytes);
      await last.ready();
      expect(readFileSync(join(dest, "tokenizer.py"), "utf8")).toBe("reviewed");
      last.unload();
      writeFileSync(shard, "modified");
      await expect(last.ready()).rejects.toThrow("damaged");
      writeFileSync(join(dir, file), bytes);
      await last.ready();
      expect(readFileSync(shard, "utf8")).toBe("original");
      f.revoke();
      await last.refreshList();
      expect(last.info().models.map((m) => m.id)).not.toContain(model.id);
      await expect(last.ready()).rejects.toThrow();
    } finally {
      await f.stop();
    }
  },
  120000,
);

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

function exercise(name: string, run: (t: TestServer, side: string, marker: (name: string) => string) => Promise<void>) {
  withPython(
    name,
    async () => {
      const f = await fixture();
      try {
        const marker = (name: string) => join(f.dir, "slots", "omlx", "cache", name);
        writeFileSync(marker("refused"), "");
        const { chat } = await f.t.host.call("chats.create", { title: "Second" });
        await run(f.t, chat.id, marker);
      } finally {
        await f.stop();
      }
    },
    60000,
  );
}

exercise("truncated output is an incomplete reply, including when another slot forces recovery", async (t, side, marker) => {
  const main = t.mainChatId;
  const local = t.app.services.localModel;
  await t.ask(main, "first");
  const session = t.app.services.chats.engineSession(main, "opencode");
  const original = local.gate.handle.bind(local.gate);
  let requests = 0;
  local.gate.handle = (req, path) => {
    if (path === "/v1/chat/completions" && (req.headers.get("x-opencode-session-id") ?? req.headers.get("x-opencode-session")) === session)
      requests++;
    return original(req, path);
  };
  for (const name of ["truncate", "pause-after-text", "exit-after-text"]) {
    requests = 0;
    writeFileSync(marker(name), "");
    const running = t.ask(main, "interrupt: " + name);
    if (name === "pause-after-text") {
      await waitFor(() => existsSync(marker("writing")));
      writeFileSync(marker("stream-refusal"), "");
      expect(textOf(await t.ask(side, "force restart"))).toBe("Recovered.");
    }
    const partial = await running;
    expect(partial.status).toBe("error");
    expect(partial.error).toContain("partway");
    expect(textOf(partial)).toBe("Half written...");
    expect(requests).toBe(1);
    expect(textOf(await t.ask(main, "next message"))).toBe("Recovered.");
  }
});

exercise("Stop removes a queued stable request while both slots are occupied", async (t, side, marker) => {
  const local = t.app.services.localModel;
  const { chat } = await t.host.call("chats.create", { title: "Queued" });
  writeFileSync(marker("hold"), "");
  const busy = Promise.all([t.ask(t.mainChatId, "hold-slot one"), t.ask(side, "hold-slot two")]);
  try {
    await waitFor(() => local.gate.state().slotsBusy === 2);
    await t.host.call("messages.send", { chatId: chat.id, text: "cancel-queued" });
    await waitFor(() => t.app.services.chats.get(chat.id).modelWait === "queued");
    expect((await t.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await waitFor(() => local.gate.state().queued === 0);
    expect(local.gate.state().slotsBusy).toBe(2);
  } finally {
    rmSync(marker("hold"), { force: true });
    await busy;
  }
  await t.app.services.turns.idle(chat.id);
  expect(existsSync(marker("cancelled-reached"))).toBe(false);
  expect(textOf(await t.ask(chat.id, "continue"))).toBe("Recovered.");
});

exercise("deletion reserves the chat, purges its snapshot and rejects invalid requests without restarting", async (t, side, marker) => {
  const local = t.app.services.localModel;
  const snapshot = join(t.dirs.dataDir, "context", side + ".json");
  const chats = t.app.services.chats;
  const worker = chats.createWorker(side, "Child");
  const childSnapshot = join(t.dirs.dataDir, "context", worker.id + ".json");
  writeFileSync(childSnapshot, "{}");
  await t.ask(side, "snapshot");
  expect(existsSync(snapshot)).toBe(true);
  const remove = (chatId: string) => t.host.call("chats.delete", { chatId });
  const first = await local.ready();
  writeFileSync(marker("page"), "");
  await expect(remove(t.mainChatId)).rejects.toThrow("can't be deleted");
  expect((await local.ready()).key).toBe(first.key);
  expect(existsSync(marker("page"))).toBe(true);
  writeFileSync(marker("hold"), "");
  const busy = t.ask(t.mainChatId, "hold-slot during delete");
  await waitFor(() => local.gate.running);
  const deletion = remove(side);
  try {
    await waitFor(() => !!local["clearing"]);
    await expect(t.host.call("messages.send", { chatId: side, text: "too late" })).rejects.toThrow("being deleted");
    await expect(remove(side)).rejects.toThrow("being deleted");
    await expect(t.host.call("messages.send", { chatId: worker.id, text: "also too late" })).rejects.toThrow("being deleted");
    expect(() => chats.createWorker(side, "Too late")).toThrow("being deleted");
  } finally {
    rmSync(marker("hold"), { force: true });
  }
  expect(textOf(await busy)).toBe("Recovered.");
  await deletion;
  expect(t.app.services.chats.exists(side)).toBe(false);
  expect(existsSync(snapshot)).toBe(false);
  expect(existsSync(childSnapshot)).toBe(false);
  expect(existsSync(marker("page"))).toBe(false);
  const next = await local.ready();
  await expect(remove(side)).rejects.toThrow("not found");
  expect((await local.ready()).key).toBe(next.key);
});

exercise("the second cache read must succeed at both HTTP and model level", async (t, side, marker) => {
  await t.ask(side, "first");
  const gate = t.app.services.localModel.gate;
  const session = t.app.services.chats.engineSession(side, "opencode")!;
  const body = gate.lastRequest(session)!;
  const warm = () => gate.prefill(session, { ...body, messages: [...(body.messages as unknown[]), { role: "user", content: "." }] });
  for (const mode of ["fail-second", "error-in-body"]) {
    writeFileSync(marker(mode), "");
    expect(await warm()).toBe(false);
    expect(existsSync(marker("second-erred"))).toBe(true);
    rmSync(marker(mode));
    rmSync(marker("second-erred"));
  }
  expect(await warm()).toBe(true);
});

exercise("two slots hitting a second crash share the same restart limit", async (t, side, marker) => {
  const gate = t.app.services.localModel.gate;
  const handle = gate.handle.bind(gate);
  let calls = 0;
  gate.handle = (req, path) => {
    if (path === "/v1/chat/completions") calls++;
    return handle(req, path);
  };
  writeFileSync(marker("crash-before-output"), "");
  expect(textOf(await t.ask(t.mainChatId, "first crash"))).toBe("Recovered.");
  expect(calls).toBe(1); // The gate retries internally. No hidden turn before the caller resumes.
  writeFileSync(marker("double-crash"), "");
  const replies = await Promise.all([t.ask(t.mainChatId, "double one"), t.ask(side, "double two")]);
  expect(existsSync(marker("both-reading"))).toBe(true);
  expect(replies.map((m) => m.status)).toEqual(["error", "error"]);
  for (const m of replies) expect(m.error).toContain("ran out of memory");
  expect(textOf(await t.ask(side, "new turn"))).toBe("Recovered.");
});

exercise("a truncated summary never replaces the checkpoint", async (t, side, marker) => {
  const { turns, chats } = t.app.services;
  await t.ask(side, "before compaction");
  const before = chats.latestCheckpoint(side);
  const cancelled = turns.compact(side);
  expect(turns.cancel(side)).toBe(true);
  await expect(cancelled).rejects.toThrow();
  expect(existsSync(marker("summary-request"))).toBe(false);
  writeFileSync(marker("truncate"), "");
  await expect(turns.compact(side)).rejects.toThrow();
  expect(existsSync(marker("summary-request"))).toBe(true);
  expect(existsSync(marker("truncate"))).toBe(false);
  expect(chats.latestCheckpoint(side)).toEqual(before);
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("start fresh hydrates current memory after notes were already delivered", async (t) => {
  const { wiki } = t.app.services;
  const chat = t.mainChatId;
  await t.ask(chat, "initial");
  const snapshot = join(t.dirs.dataDir, "context", chat + ".json");
  await wiki.write(MEMORY, wiki.read(MEMORY) + "\n- Enjoys almond tea\n", "test");
  await t.ask(chat, "receive notes");
  const read = () => JSON.parse(readFileSync(snapshot, "utf8"));
  expect(read().told[MEMORY]).toContain("almond tea");
  expect(read().text).not.toContain("almond tea");
  const worker = t.app.services.chats.createWorker(chat, "Previously queued", { waiting: true });
  t.app.services.chats.startWaiting(worker.id);
  await expect(t.host.call("chats.startFresh", {})).rejects.toThrow(/still (running|working)/);
  t.app.services.chats.endWorker(worker.id);
  await t.host.call("chats.startFresh", {});
  expect(existsSync(snapshot)).toBe(false);
  await t.ask(chat, "fresh turn");
  expect(read().text).toContain("almond tea");
});

exercise("manual compaction owns the session until it finishes", async (t, side, marker) => {
  const { turns } = t.app.services;
  await t.ask(side, "before compaction");
  const gate = t.app.services.localModel.gate;
  const session = t.app.services.chats.engineSession(side, "opencode")!;
  const tools = () => JSON.stringify(gate.lastRequest(session)?.tools);
  const original = tools();
  expect(original).toBeDefined();
  writeFileSync(marker("hold-summary"), "");
  const first = turns.compact(side);
  try {
    await waitFor(() => existsSync(marker("summarizing")));
    let idle = false;
    void turns.idle(side).then(() => {
      idle = true;
    });
    await Bun.sleep(50);
    expect(idle).toBe(false);
    expect(tools() === original).toBe(true);
  } finally {
    rmSync(marker("hold-summary"));
    await first;
  }
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("a disconnected hidden warmup releases its slot", async (t, side, marker) => {
  await t.ask(side, "first");
  const gate = t.app.services.localModel.gate;
  const abort = new AbortController();
  writeFileSync(marker("hold-warm"), "");
  const path = "/v1/chat/completions";
  const warm = gate.readStart(async (id) => {
    await gate.handle(
      new Request("http://localhost" + path, {
        method: "POST",
        signal: abort.signal,
        body: JSON.stringify({
          messages: [
            { role: "system", content: "instructions" },
            { role: "user", content: id },
          ],
        }),
      }),
      path,
    );
  }, true);
  try {
    await waitFor(() => existsSync(marker("warming")));
    abort.abort();
    await Bun.sleep(150);
    expect(gate.running).toBe(false);
  } finally {
    rmSync(marker("hold-warm"));
    await warm;
  }
});

exercise("deleting a parent stops an independent worker and removes its cached request", async (t, side, marker) => {
  const { chats, turns, localModel } = t.app.services;
  const worker = chats.createWorker(side, "Scheduled");
  writeFileSync(marker("hold"), "");
  turns.sendSystem(worker.id, "hold-slot for worker");
  try {
    await waitFor(() => localModel.gate.running);
    const session = chats.engineSession(worker.id, "opencode")!;
    expect(localModel.gate.lastRequest(session)).toBeDefined();
    const deleting = t.host.call("chats.delete", { chatId: side });
    try {
      await waitFor(() => !chats.exists(side));
      expect(localModel.gate.lastRequest(session)).toBeUndefined();
    } finally {
      rmSync(marker("hold"), { force: true });
      await deleting;
    }
  } finally {
    rmSync(marker("hold"), { force: true });
  }
});

exercise("cancelling the only load waiter leaves shared startup and readiness intact", async (t, side, marker) => {
  const local = t.app.services.localModel;
  local.unload();
  writeFileSync(marker("hold-load"), "");
  const cancel = new AbortController();
  const path = "/v1/chat/completions";
  const call = local.gate.handle(
    new Request("http://localhost" + path, { method: "POST", body: JSON.stringify({ messages: [] }), signal: cancel.signal }),
    path,
  );
  try {
    await waitFor(() => local.gate.state().waitingForModel === 1);
    cancel.abort();
    await Bun.sleep(100);
    expect(local.gate.state().waitingForModel).toBe(0);
  } finally {
    rmSync(marker("hold-load"));
    expect((await call).status).toBe(499);
    await local.ready();
  }
  expect(local.info().state).toBe("ready");
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("recovery cannot silently start a third attempt after a second prefill crash", async (t, side, marker) => {
  writeFileSync(marker("stream-refusal"), "");
  writeFileSync(marker("crash-before-output"), "");
  const reply = await t.ask(side, "fail twice");
  expect(existsSync(marker("crash-before-output"))).toBe(false);
  expect(reply.status).toBe("error");
  expect(textOf(await t.ask(side, "new message"))).toBe("Recovered.");
});

exercise("a disconnect after the final token cannot replay the response", async (t, side, marker) => {
  writeFileSync(marker("lost-usage"), "");
  const reply = await t.ask(side, "lose usage");
  expect(textOf(reply)).toBe("Finished.");
  expect(reply.status).toBe("complete");
});

exercise("a failed startup warmup cannot leave a dead engine marked ready", async (t, side, marker) => {
  const local = t.app.services.localModel;
  local.unload();
  writeFileSync(marker("exit-warming"), "");
  await local.ready().catch(() => undefined);
  expect(existsSync(marker("exit-warming"))).toBe(false);
  await waitFor(() => !local["loaded"] || local.info().state === "error");
  expect(local.info().state).not.toBe("ready");
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

withPython("one 64K window fits in the GPU budget and the gate and oMLX agree on one slot", async () => {
  const f = await fixture(true);
  try {
    expect(f.local.info().recommended).toBe(f.model.id);
    expect(f.model.slots).toBe(1);
    expect(f.target.slots).toBe(1);
  } finally {
    await f.stop();
  }
});

withPython(
  "a signed slot update applies to the installed model in Recommended and Advanced",
  async () => {
    const f = await fixture();
    try {
      expect(f.target.slots).toBe(2);
      const count = join(f.dir, "slots", "omlx", "cache", "concurrency");
      f.setSlots(1, 3);
      await f.local.refreshList();
      expect((await f.local.ready()).slots).toBe(1);
      expect(readFileSync(count, "utf8")).toBe("1");
      await f.t.host.call("settings.setModel", { provider: "mac-local", model: f.model.id });
      f.setSlots(2, 4);
      await f.local.refreshList();
      expect((await f.local.ready()).slots).toBe(2);
      expect(readFileSync(count, "utf8")).toBe("2");
      expect(f.local.info().mode).toBe("advanced");
    } finally {
      await f.stop();
    }
  },
  60000,
);

exercise("a large paste compacts only prior history and a rejected paste leaves the next turn usable", async (t, side, marker) => {
  const { chats } = t.app.services;
  const prior = await t.ask(side, "first");
  const old = chats.engineSession(side, "opencode");
  const paste = await t.ask(side, "large-but-fits " + "x".repeat(9000));
  expect(textOf(paste)).toBe("Recovered.");
  expect(existsSync(marker("summary-request"))).toBe(true);
  expect(chats.latestCheckpoint(side)?.upToMessageId).toBe(prior.id);
  const session = chats.engineSession(side, "opencode");
  expect(session).toBeDefined();
  expect(session).not.toBe(old);
  const rejected = await t.ask(side, "x".repeat(92000));
  expect(rejected.error).toContain("Split");
  expect(chats.engineSession(side, "opencode")).toBe(session);
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("stop while preparing a large paste keeps the previous session and checkpoint", async (t, side, marker) => {
  const { chats } = t.app.services;
  await t.ask(side, "first");
  const old = chats.engineSession(side, "opencode");
  writeFileSync(marker("hold-summary"), "");
  const pending = t.ask(side, "large-but-fits " + "x".repeat(9000));
  try {
    await waitFor(() => existsSync(marker("summarizing")));
    expect((await t.host.call("turn.cancel", { chatId: side })).cancelled).toBe(true);
  } finally {
    rmSync(marker("hold-summary"), { force: true });
  }
  expect((await pending).error).toBe("Stopped");
  expect(chats.engineSession(side, "opencode")).toBe(old);
  expect(chats.latestCheckpoint(side)).toBeUndefined();
  expect(buildSeed(chats, side, "opencode", "zzzz", "UTC")).toBeUndefined();
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("a paste queued behind a reply stays outside the checkpoint", async (t, side, marker) => {
  const { chats, turns, localModel } = t.app.services;
  writeFileSync(marker("hold"), "");
  const first = t.ask(side, "hold-slot first");
  try {
    await waitFor(() => localModel.gate.state().slotsBusy === 1);
    await t.host.call("messages.send", { chatId: side, text: "large-but-fits " + "x".repeat(9000) });
  } finally {
    rmSync(marker("hold"), { force: true });
  }
  const through = (await first).id;
  await turns.idle(side);
  expect(chats.latestCheckpoint(side)?.upToMessageId).toBe(through);
  expect(chats.listMessages(side, { limit: 30 }).messages.at(-1)?.status).toBe("complete");
});

exercise("a paste that no longer fits beside its new summary is excluded from resume", async (t, side) => {
  const { chats } = t.app.services;
  const prior = await t.ask(side, "first");
  const rejected = await t.ask(side, "large-but-fits no-seed-room " + "x".repeat(9000));
  expect(rejected.error).toContain("Split");
  expect(chats.latestCheckpoint(side)?.upToMessageId).toBe(prior.id);
  expect(buildSeed(chats, side, "opencode", "zzzz", "UTC") ?? "").not.toContain("no-seed-room");
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

exercise("a final paste refusal does not poison the next turn", async (t, side) => {
  const rejected = await t.ask(side, "oversized-framing " + "x".repeat(9000));
  expect(rejected.error).toContain("Split");
  expect(buildSeed(t.app.services.chats, side, "opencode", "zzzz", "UTC")).toBeUndefined();
  expect(textOf(await t.ask(side, "continue"))).toBe("Recovered.");
});

withPython(
  "32 GB adopts a 64K recommendation and keeps two Advanced slots at 48K",
  async () => {
    const f = await fixture(false, 49152);
    try {
      f.offerWindows();
      await f.local.refreshList();
      expect(f.local.info().context).toBe(49152);
      f.local["d"].now = () => Date.now() + 2 * 86400000;
      f.local["tick"]();
      await waitFor(() => f.t.app.services.settings.file.value.localModel?.context === 65536);
      const one = await f.local.ready();
      expect([one.slots, one.omlx?.context]).toEqual([1, 65536]);
      await f.t.host.call("settings.setModel", { provider: "mac-local", model: f.model.id });
      for (const [tokens, slots] of [
        [49152, 2],
        [65536, 1],
      ] as const) {
        await f.t.host.call("localModel.setContext", { tokens });
        await waitFor(() => f.t.app.services.settings.file.value.localModel?.context === tokens);
        const target = await f.local.ready();
        expect([target.slots, target.omlx?.context]).toEqual([slots, tokens]);
        expect(readFileSync(join(f.dir, "slots", "omlx", "cache", "concurrency"), "utf8")).toBe(String(slots));
      }
    } finally {
      await f.stop();
    }
  },
  60000,
);

for (const mode of ["persistent-http-refusal", "persistent-refusal"])
  exercise(mode + " explains how to free memory and ends the turn", async (t, side, marker) => {
    writeFileSync(marker(mode), "");
    const reply = await t.ask(side, "too little room");
    expect(reply.status).toBe("error");
    expect(reply.error).toContain("choose a smaller model");
    rmSync(marker(mode));
    expect(textOf(await t.ask(side, "after freeing memory"))).toBe("Recovered.");
  });
