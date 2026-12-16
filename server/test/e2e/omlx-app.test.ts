// Opt-in Studio qualification through the same KrewBot server, OpenCode, device RPCs and sandbox as the app.
// Use APFS clones of a prepared installation so a run doesn't require two extra copies of a 33 GiB model.
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY } from "../../src/memory/wiki.ts";
import { ownsOmlx } from "../../src/runtime/local/llama-server.ts";
import { startTestServer, textOf } from "../support/harness.ts";

// Exercise the exact profile the app gave its engine. Run after the timed turns.
function checkMetalSandbox(runtime: string, dataDir: string) {
  const interpreter = join(runtime, "KrewBotEngine.app/Contents/MacOS/KrewBotEngine");
  if (!existsSync(interpreter)) return;
  const profile = join(dataDir, "run", "llama-server.sb");
  const base = realpathSync(Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_CACHE_DIR"]).stdout.toString().trim());
  const cache = join(base, "com.krewbot.omlx.engine");
  const check = Bun.spawnSync([
    "/usr/bin/sandbox-exec",
    "-f",
    profile,
    interpreter,
    "-I",
    "-B",
    "-c",
    `from pathlib import Path
import sys
base, cache = map(Path, sys.argv[1:3])
def probe(directory):
    path = directory / sys.argv[3]
    try:
        path.touch(exist_ok=False)
    except PermissionError:
        return False
    path.unlink()
    return True
for name in ("com.apple.metal", "com.apple.metalfe"):
    assert any((cache / name).iterdir())
    assert probe(cache / name)
    if (base / name).is_dir():
        assert not probe(base / name)
assert not probe(base)
assert not probe(cache)
`,
    base,
    cache,
    "krewbot-check-" + crypto.randomUUID(),
  ]);
  expect(check.exitCode, check.stderr.toString()).toBe(0);
}

const fixture = process.env.KREWBOT_OMLX_FIXTURE;
test.skipIf(!fixture)(
  "Run on this Mac with the sandboxed Qwen4 oMLX build",
  async () => {
    const root = fixture!;
    const background = process.env.KREWBOT_TEST_BACKGROUND === "1";
    const runtime = join(root, "runtime.tar.gz");
    const pin = process.env.KREWBOT_TEST_RUNTIME_SHA;
    if (pin) expect(pin).toMatch(/^[a-f0-9]{64}$/);
    const file = "engine-model.tar";
    const archive = join(root, file);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const model = {
      id: "app-qwen4",
      name: "Qwen4",
      engine: "omlx",
      file,
      sizeBytes: statSync(archive).size,
      sha256: process.env.KREWBOT_TEST_ARCHIVE_SHA ?? "0eac0ab11cacbc98fb36f8ccc90bc1bf9540464a65d657f07c3f0a6149e4df4f",
      treeSha256: "a0d5f007fb372ae0dedb8df667f8cd228418165bea2c7813c928f1659a2ea58b",
      minApp: "1.0.0",
      maxContext: 131072,
      slots: 1,
      slotsByMemory: [{ minMemoryGB: 96, slots: Number(process.env.KREWBOT_TEST_SLOTS ?? 2) }],
      minMemoryGB: 48,
      trustRemoteCode: true,
      pleOffload: true,
      settings: { mtp: true },
    };
    const manifest = JSON.stringify({
      schema: 1,
      serial: 1,
      channel: "dev",
      models: [model],
      tiers: [{ minMemoryGB: 48, model: model.id }],
      recommended: [{ minMemoryGB: 48, model: model.id, context: Number(process.env.KREWBOT_TEST_CONTEXT ?? 65536) }],
    });
    const files = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (pin && req.url.endsWith("/runtime.tar.gz")) return new Response(Bun.file(runtime));
        return new Response(req.url.endsWith(".sig") ? sign(null, Buffer.from(manifest), privateKey).toString("base64") : manifest);
      },
    });
    process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = files.url + "manifest.json";
    process.env.KREWBOT_UPDATE_CHANNEL = "dev";
    const preload = process.env.KREWBOT_TEST_PRELOAD === "1";
    const resume = process.env.KREWBOT_TEST_RESUME === "1";
    const home = preload || resume ? realpathSync(mkdtempSync(join(tmpdir(), "kb-preload-"))) : undefined;
    const startServer = () =>
      startTestServer({
        home,
        configureModel: false,
        sandbox: true,
        localModel: {
          ...(pin
            ? {
                omlxRuntime: {
                  engine: "omlx" as const,
                  build: "dev-0.8.5",
                  sha256: pin,
                  treeSha256: process.env.KREWBOT_TEST_RUNTIME_TREE,
                  sizeBytes: statSync(runtime).size,
                  url: files.url + "runtime.tar.gz",
                },
              }
            : { omlxBinary: join(root, "runtime/bin/omlx") }),
          manifestKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
        },
      });
    let t = await startServer();
    try {
      const dir = join(t.dirs.dataDir, "models");
      const folder = join(dir, "omlx", file);
      mkdirSync(folder, { recursive: true });
      for (const [src, dest] of [
        [archive, join(dir, file)],
        [join(root, "weights"), join(folder, "weights")],
      ] as const)
        expect(Bun.spawnSync(["/bin/cp", "-cR", src, dest]).exitCode).toBe(0);
      const local = t.app.services.localModel;
      await local.refreshList();
      console.log("selected", local.info().recommended);
      expect(local.info().recommended).toBe(model.id);
      // Observe the real app boundary without opening a second connection to the engine.
      const handle = local.gate.handle.bind(local.gate);
      const streams: { first: number; last: number; tokens: number }[] = [];
      let serial = 0;
      let started: (() => void) | undefined;
      let writing: (() => void) | undefined;
      local.gate.handle = async (req, path) => {
        const at = performance.now();
        const id = ++serial;
        const elapsed = () => Math.round(performance.now() - at);
        const res = await handle(req, path);
        console.log(JSON.stringify({ id, path, status: res.status, headersMs: elapsed() }));
        if (res.ok && path === "/v1/chat/completions") started?.();
        if (!res.ok && res.status !== 404) {
          console.warn("request failed", res.status);
        }
        if (!res.body || !res.headers.get("content-type")?.includes("event-stream")) return res;
        let firstMs: number | undefined, visibleMs: number | undefined, toolMs: number | undefined, usage: unknown;
        let line = "",
          gap = 0,
          last = 0;
        const pauses: number[][] = [];
        let events = 0;
        let recorded = false;
        const record = () => {
          if (recorded) return;
          recorded = true;
          if (firstMs !== undefined && usage && typeof usage === "object" && "completion_tokens" in usage)
            streams.push({ first: at + firstMs, last: at + last, tokens: Number(usage.completion_tokens) });
          console.log(JSON.stringify({ id, firstMs, visibleMs, toolMs, gap, doneMs: elapsed(), last, events, pauses, usage }));
        };
        const decoder = new TextDecoder();
        return new Response(
          res.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) {
                controller.enqueue(chunk);
                line += decoder.decode(chunk, { stream: true });
                const lines = line.split("\n");
                line = lines.pop()!;
                for (const entry of lines) {
                  if (!entry.startsWith("data: {")) continue;
                  const data = JSON.parse(entry.slice(6));
                  if (data.usage) {
                    usage = data.usage;
                    record();
                  }
                  const delta = data.choices?.[0]?.delta;
                  if (!delta) continue;
                  if (delta.content || delta.reasoning_content || delta.tool_calls) {
                    const now = elapsed();
                    firstMs ??= now;
                    writing?.();
                    if (last) gap = Math.max(gap, now - last);
                    if (last && now - last >= 100) pauses.push([events, now - last]);
                    events++;
                    last = now;
                    if (delta.content) visibleMs ??= now;
                    if (delta.tool_calls) toolMs ??= now;
                  }
                }
              },
              flush: record,
            }),
          ),
          { status: res.status, headers: res.headers },
        );
      };
      if (background)
        t.app.services.settings.file.update((d) => {
          d.model = { ...d.model!, stableContext: true };
        });
      const start = performance.now();
      await t.host.call("settings.setModel", { provider: "mac-local" });
      const target = await local.ready();
      expect(target.omlx?.context).toBe(Number(process.env.KREWBOT_TEST_CONTEXT ?? 65536));
      console.log("ready", Math.round(performance.now() - start), target.omlx);
      expect(target.omlx?.id).toBe("weights");
      expect(target.slots).toBe(model.slotsByMemory[0]!.slots);
      const disallowed = await local.gate.handle(
        new Request("http://localhost/v1/models/weights/unload", { method: "POST", body: "{}" }),
        "/v1/models/weights/unload",
      );
      expect(disallowed.status).toBe(404);
      const probe = async (chat: string, name: string, prompt: string) => {
        const begin = performance.now();
        console.log(JSON.stringify({ turn: name, start: Math.round(begin - start) }));
        let deviceMs: number | undefined;
        const stages = new Set<string>();
        const off = t.host.onEvent((e) => {
          if (e.type === "chat.upserted" && e.chat.id === chat && e.chat.modelWait) stages.add(e.chat.modelWait);
          if (e.type === "part.delta" && e.chatId === chat && e.text) deviceMs ??= Math.round(performance.now() - begin);
        });
        const reply = await t.ask(chat, prompt).finally(off);
        console.log(
          JSON.stringify({
            name,
            deviceMs,
            stages: [...stages],
            error: reply.error,
            ms: Math.round(performance.now() - begin),
            status: reply.status,
            chars: textOf(reply).length,
            parts: reply.parts.map((p) => p.type),
          }),
        );
        expect(reply.status).toBe("complete");
        expect(textOf(reply).trim().length).toBeGreaterThan(0);
        return reply;
      };
      if (resume) {
        const short = "Reply only with Ready. Do not use any tools.";
        const ids = [t.mainChatId];
        for (let i = 1; i < 3; i++) ids.push((await t.host.call("chats.create", { title: "Resume " + i })).chat.id);
        const metrics = (id: string) => {
          const services = t.app.services;
          const session = services.chats.engineSession(id, "opencode")!;
          const usage = services.localModel.gate.lastReuse(session);
          expect(usage?.matched ?? 0).toBeGreaterThan(0);
          console.log("reuse", ids.indexOf(id) < 0 ? "fresh" : ids.indexOf(id), JSON.stringify(usage), services.usage.context(id)?.tokens);
          return usage!;
        };
        const fresh = (await t.host.call("chats.create", { title: "Fresh" })).chat.id;
        await probe(fresh, "fresh", short);
        const shared = metrics(fresh);
        expect(shared.matched).toBeGreaterThan(shared.prompt * 0.9);
        for (const [i, id] of ids.entries()) {
          await probe(id, "new-" + i, "Chat " + i + "\n" + "Read this note. ".repeat(i === 0 ? 5500 : 900) + short);
          metrics(id);
        }
        await probe(ids[0]!, "return", short);
        const returning = metrics(ids[0]!);
        expect(returning.matched).toBeGreaterThan(returning.prompt * 0.9);
        await t.stop();
        t = await startServer();
        const services = t.app.services;
        const reloaded = services.localModel;
        for (let i = 0; i < 1800 && reloaded.info().state !== "ready"; i++) await Bun.sleep(100);
        expect(reloaded.info().state).toBe("ready");
        await probe(ids[0]!, "restart", short);
        const restarted = metrics(ids[0]!);
        expect(restarted.matched).toBeGreaterThan(restarted.prompt * 0.9);
        // Evict the session's in-process metadata without removing the engine's SSD pages.
        const firstSession = services.chats.engineSession(ids[0]!, "opencode")!;
        for (let i = 0; i < 9; i++) {
          const chat = (await t.host.call("chats.create", { title: "Switch " + i })).chat;
          await probe(chat.id, "switch-" + i, short);
        }
        expect(reloaded.gate.lastRequest(firstSession)).toBeUndefined();
        expect(reloaded.gate.lastRequest(firstSession, true)).toBeDefined();
        const notes = Array.from({ length: 95 }, (_, i) => "- Project " + i + " is in the blue folder.").join("\n");
        await services.wiki.write(MEMORY, services.wiki.read(MEMORY) + "\n- Enjoys jasmine tea\n" + notes, "test");
        let hydrated = false;
        const reads: Promise<boolean>[] = [];
        const prefill = reloaded.prefill.bind(reloaded);
        reloaded.prefill = (session, body) => {
          const prefix = JSON.stringify(body.messages);
          hydrated = session === firstSession && prefix.includes("Enjoys jasmine tea") && prefix.includes("<conversation-checkpoint>");
          const read = prefill(session, body);
          reads.push(read);
          return read;
        };
        const idle = services.idleCompaction!;
        idle["d"].now = () => Date.now() + 31 * 60000;
        const current = services.usage.context(ids[0]!)!;
        console.log("before-compact", current.tokens, current.compactAt);
        expect(idle.due().some((c) => c.chatId === ids[0])).toBe(true);
        const begin = performance.now();
        expect(await idle.check()).toContain(ids[0]!);
        expect(services.chats.latestCheckpoint(ids[0]!)?.summary.length).toBeGreaterThan(0);
        console.log("summary-ms", Math.round(performance.now() - begin));
        expect(hydrated).toBe(true);
        expect(reads.length).toBe(1);
        expect(await reads[0]).toBe(true);
        console.log("summary-ready-ms", Math.round(performance.now() - begin));
        expect(await idle.check()).not.toContain(ids[0]!);
        await probe(ids[0]!, "after-summary", short);
        // A shared system prefix alone does not demonstrate reuse of the updated memory.
        expect(metrics(ids[0]!).matched).toBeGreaterThan(shared.matched + 512);
        return;
      }
      if (preload) {
        const short = "Reply only with the word Ready. Do not use any tools.";
        await probe(t.mainChatId, "selected", short);
        await t.stop();
        const installed = join(dir, "omlx-runtime", "dev-0.8.5");
        const verifyRuntime = pin && process.env.KREWBOT_TEST_RUNTIME_TREE;
        const beforeRestart = verifyRuntime ? statSync(installed).ino : undefined;
        const boot = performance.now();
        t = await startServer();
        console.log("server-open", Math.round(performance.now() - boot));
        const wait = async (label: string, since: number) => {
          const reloaded = t.app.services.localModel;
          while (reloaded.info().state !== "ready" && performance.now() - since < 180000) {
            if (reloaded.info().state === "error") throw new Error(reloaded.info().error);
            await Bun.sleep(50);
          }
          expect(reloaded.info().state).toBe("ready");
          console.log(label, Math.round(performance.now() - since));
        };
        await wait("preloaded", boot);
        await probe(t.mainChatId, "after-start", short);
        const other = (await t.host.call("chats.create", { title: "Delete me" })).chat.id;
        const before = performance.now();
        await t.host.call("chats.delete", { chatId: other });
        console.log("deletion", Math.round(performance.now() - before));
        expect(existsSync(join(dir, "slots", "omlx"))).toBe(false);
        await wait("after-delete-ready", before);
        await probe(t.mainChatId, "after-delete", short);
        await t.stop();
        const immediate = performance.now();
        t = await startServer();
        console.log("immediate-open", Math.round(performance.now() - immediate));
        await probe(t.mainChatId, "immediate", short);
        if (beforeRestart !== undefined) {
          expect(statSync(installed).ino).toBe(beforeRestart);
          await t.stop();
          const extra = join(installed, "unexpected.py");
          writeFileSync(extra, "# not in the signed runtime");
          const repair = performance.now();
          t = await startServer();
          await wait("repaired", repair);
          expect(existsSync(extra)).toBe(false);
          await probe(t.mainChatId, "after-repair", short);
        }
        return;
      }
      if (process.env.KREWBOT_TEST_TIMING === "1") {
        const short = "Reply only with the word Ready. Do not use any tools.";
        const list = "Write an uninterrupted numbered list of 120 common household items. Use one line per item.";
        for (let i = 0; i < 4; i++) {
          const chat = (await t.host.call("chats.create", { title: "Timing " + i })).chat.id;
          await probe(chat, "short-" + i, short);
          await probe(chat, "list-" + i, list);
        }
        // Unique first system text prevents reuse of the previous chat's prompt.
        for (let i = 0; i < 3; i++) {
          const job = await t.app.services.turns.runHidden({
            chatId: t.mainChatId,
            passId: "fresh-" + i,
            timeZone: "UTC",
            systemPrompt: "Run " + i + " Ignore the following padding. " + " x".repeat(23400),
            onlyTools: [],
            prompt: list,
          });
          console.log("fresh", i, job.ok, job.text.length);
          expect(job.ok).toBe(true);
        }
        checkMetalSandbox(pin ? join(dir, "omlx-runtime", "dev-0.8.5") : join(root, "runtime"), t.dirs.dataDir);
        return;
      }
      await probe(t.mainChatId, "first", "Reply only with the word Ready. Do not use any tools.");
      const other = (await t.host.call("chats.create", { title: "Second" })).chat.id;
      if (process.env.KREWBOT_TEST_PAIRS === "1") {
        await probe(other, "prime", "Reply only with Ready.");
        for (let round = 0; round < 3; round++) {
          const prompts = ["kitchen", "garden"].map(
            (topic) => `Write an uninterrupted numbered list of 120 ${topic} items for collection ${round}. One item per line. No tools.`,
          );
          streams.length = 0;
          const begin = performance.now();
          await Promise.all([t.mainChatId, other].map((chat, i) => probe(chat, `pair-${round}-${i}`, prompts[i]!)));
          const ms = Math.round(performance.now() - begin);
          expect(streams).toHaveLength(2);
          const overlapMs = Math.max(0, Math.round(Math.min(...streams.map((s) => s.last)) - Math.max(...streams.map((s) => s.first))));
          const tokens = streams.reduce((sum, s) => sum + s.tokens, 0);
          console.log(JSON.stringify({ round, ms, overlapMs, tokens, tokensPerSecond: (1000 * tokens) / ms }));
          expect(streams.every((s) => s.tokens > 100)).toBe(true);
        }
        return;
      }
      if (process.env.KREWBOT_TEST_FAILURE === "1") {
        expect(target.slots).toBe(2);
        const pidFile = join(dir, "llama-server.pid");
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(ownsOmlx(pid, dir)).toBe(true);
        let opened = 0;
        let output = false;
        writing = () => {
          output = true;
        };
        started = () => {
          if (++opened !== 2 || output || !ownsOmlx(pid, dir)) return;
          console.log("crash during prefill", local.gate.state());
          process.kill(pid, "SIGKILL");
        };
        const padding = " xyz".repeat(22000);
        const calls = await Promise.all(
          [t.mainChatId, other].map((chat, i) =>
            probe(chat, "interrupted-" + i, "Ignore the padding in batch " + i + padding + "\nReply only with Ready."),
          ),
        );
        started = undefined;
        writing = undefined;
        expect(opened).toBe(2);
        expect(calls.every((r) => !r.parts.some((p) => p.type === "tool"))).toBe(true);
        expect((await local.ready()).key).not.toBe(target.key);
        expect(local.gate.state().slotsBusy).toBe(0);
        await Promise.all([t.mainChatId, other].map((chat, i) => probe(chat, "continued-" + i, "Reply only with Hello.")));
        return;
      }
      if (background) {
        expect(target.start).toBeDefined();
        const sustained = "Write an uninterrupted numbered list of 120 common household items. Use one line per item.";
        await probe(t.mainChatId, "sustained", sustained);
        for (const phase of ["reading", "writing"]) {
          const ready = Promise.withResolvers<void>();
          if (phase === "reading") started = ready.resolve;
          else writing = ready.resolve;
          const begin = performance.now();
          const job = t.app.services.turns.runHidden({
            chatId: other,
            passId: "background-qualification",
            timeZone: "UTC",
            systemPrompt: "Return just the requested text.",
            onlyTools: [],
            prompt: phase === "reading" ? "Ignore this padding and reply OK.\n" + " xyz".repeat(30000) + "\nReply OK." : sustained,
          });
          await Promise.race([
            ready.promise,
            job.then(() => {
              throw new Error("Background turn ended before the requested phase");
            }),
          ]);
          started = undefined;
          writing = undefined;
          const foreground = probe(t.mainChatId, "during-" + phase, "Reply only with the word Ready.");
          const result = await job;
          console.log(
            JSON.stringify({ phase, backgroundMs: Math.round(performance.now() - begin), chars: result.text.length, ok: result.ok }),
          );
          await foreground;
          expect(result.ok).toBe(true);
        }
        const pid = Number(readFileSync(join(dir, "llama-server.pid"), "utf8"));
        expect(pid).toBeGreaterThan(1);
        // Only terminate the disposable app's own engine, after both turns have finished.
        expect(ownsOmlx(pid, dir)).toBe(true);
        expect(ownsOmlx(pid, join(dir, "different"))).toBe(false);
        process.kill(pid, "SIGKILL");
        await targetExit();
        async function targetExit() {
          for (let i = 0; i < 100 && existsSync(join(dir, "llama-server.pid")); i++) await Bun.sleep(50);
          expect(existsSync(join(dir, "llama-server.pid"))).toBe(false);
        }
        const reloading = performance.now();
        while (local.info().state !== "ready" && performance.now() - reloading < 180000) {
          if (local.info().state === "error") throw new Error(local.info().error);
          await Bun.sleep(50);
        }
        expect(local.info().state).toBe("ready");
        expect((await local.ready()).key).not.toBe(target.key);
        console.log("reload", Math.round(performance.now() - reloading));
        await probe(t.mainChatId, "recovered", "Reply only with the word Hello.");
        await t.host.call("chats.delete", { chatId: other });
        expect(existsSync(join(dir, "slots", "omlx"))).toBe(false);
        return;
      }
      for (let i = 1; i <= 3; i++)
        await Promise.all([
          probe(t.mainChatId, "repeat" + i, "Reply with just the word Again."),
          probe(other, "other" + i, "Reply with just the word Hello."),
        ]);
      const tool = await probe(
        other,
        "tool",
        "Call your manual_read tool once to look up how chats work, then reply with just the word Done.",
      );
      console.log(
        "tools",
        tool.parts.filter((p) => p.type === "tool").map((p) => [p.rawName, p.status]),
      );
      const large = (await t.host.call("chats.create", { title: "Long prompt" })).chat.id;
      for (const n of [8192, 32768, ...(target.omlx!.context === 131072 ? [44000] : [])]) {
        await probe(
          large,
          "append" + n,
          "The following is padding for a performance test. Ignore the padding and reply with just OK.\n" +
            " x".repeat(n) +
            "\nEnd of padding. Reply only OK.",
        );
        await probe(large, "reuse" + n, "Reply only with the word Ready.");
      }
      await t.host.call("chats.delete", { chatId: other });
      expect(existsSync(join(dir, "slots", "omlx"))).toBe(false);
      expect(tool.parts.some((p) => p.type === "tool")).toBe(true);
    } finally {
      await t.stop();
      if (home) rmSync(home, { recursive: true, force: true });
      files.stop(true);
      delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
      delete process.env.KREWBOT_UPDATE_CHANNEL;
    }
  },
  1200000,
);
