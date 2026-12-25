// "Run on this Mac" end to end: the real OpenCode on the mac-local provider, KrewBot's download (from a local file
// server, with ranges), checksum, llama-server lifecycle and queue, with test/support/fake-llama-server.ts as the
// only stand-in (it answers as llama-server b13024 does). The Mac is a 24 GB Apple Silicon one, as the server sees it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIRST_RUN_NOTE } from "../../src/memory/instructions.ts";
import { SETUP_DONE_TEXT } from "../../src/settings/first-run.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const weights = randomBytes(256 * 1024);
const sha = createHash("sha256").update(weights).digest("hex");
let ranges = 0;
const files = Bun.serve({
  port: 0,
  fetch(req) {
    const range = req.headers.get("range")?.match(/bytes=(\d+)-/);
    if (!range) return new Response(weights);
    ranges++;
    const from = Number(range[1]);
    return new Response(weights.subarray(from), {
      status: 206,
      headers: { "content-range": `bytes ${from}-${weights.length - 1}/${weights.length}` },
    });
  },
});

let t: TestServer;
const modelsDir = () => join(t.dirs.dataDir, "models");
const llamaLog = () =>
  existsSync(join(modelsDir(), "fake-llama.jsonl"))
    ? readFileSync(join(modelsDir(), "fake-llama.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
    : [];
const info = async () => (await t.host.call("server.info", {})).localModel!;
async function until(what: () => Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await what()) return;
  throw new Error("timed out");
}

beforeAll(async () => {
  process.env.KREWBOT_LOCAL_MODEL_URL = `http://127.0.0.1:${files.port}/models/tiny.gguf`;
  process.env.KREWBOT_LOCAL_MODEL_SHA256 = sha;
  process.env.KREWBOT_LOCAL_MODEL_SIZE = String(weights.length);
  t = await startTestServer({
    // The fake is a Bun script. It cannot run as the packaged native model executable on a Mac.
    sandbox: false,
    configureModel: false,
    localModel: {
      hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      // Not this machine's disk: below 20 GB free, no cache is saved.
      disk: () => ({ free: 100e9, total: 1000e9 }),
    },
  });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  files.stop(true);
  delete process.env.KREWBOT_LOCAL_MODEL_URL;
}, 30_000);

describe("Run on this Mac", () => {
  test("offered with this Mac's pick; choosing it downloads, checks and loads the model without waiting", async () => {
    const before = await info();
    expect(before).toMatchObject({ available: true, memoryGB: 32, recommended: "test", state: "idle", keepLoaded: true });
    expect(before.models).toEqual([expect.objectContaining({ id: "test", downloaded: false, fits: true, advised: true })]);
    // A half-finished download from an earlier run is resumed with a range.
    await Bun.write(join(modelsDir(), "tiny.gguf.part"), weights.subarray(0, 1000));

    // No model named: Recommended, settings.json's model left empty.
    const { info: set } = await t.host.call("settings.setModel", { provider: "mac-local" });
    expect([set.model.provider, set.model.model, set.localModel?.mode, set.localModel?.recommended]).toEqual([
      "mac-local",
      undefined,
      "recommended",
      "test",
    ]);
    await until(async () => (await info()).state === "ready");
    expect(ranges).toBe(1);
    expect((await info()).models[0]!.downloaded).toBe(true);
    const started = llamaLog().find((e) => e.started)!.started as string[];
    expect(started).toEqual(expect.arrayContaining(["--host", "127.0.0.1", "--jinja", "-np", "1", "--slot-save-path", "-m"]));
    // The key isn't on its command line.
    expect(started.join(" ")).not.toContain("api-key");
    // It reads text only: the tools that answer with a picture aren't offered.
    expect(t.app.services.mcp.offeredNames()).not.toContain("browser_screenshot");
  }, 60_000);

  test("first run: how to greet comes with the greeting request, so the instructions stay the same after setup", async () => {
    expect((await t.host.call("server.info", {})).setupDone).toBe(false);
    await t.host.call("setup.finish", {});
    await t.app.services.turns.idle(t.mainChatId);
    const calls = llamaLog().filter((e) => e.body);
    const greeting = calls.find((e) => JSON.stringify(e.body.messages.at(-1).content).includes(SETUP_DONE_TEXT))!.body;
    expect(JSON.stringify(greeting.messages.at(-1).content)).toContain(FIRST_RUN_NOTE);
    expect(JSON.stringify(greeting.messages[0])).not.toContain("## First run");
    // Not shown in the chat.
    const shown = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.map((m) => textOf(m)).join("\n");
    expect(shown).not.toContain(FIRST_RUN_NOTE);
    await t.ask(t.mainChatId, "and now?");
    expect(llamaLog().findLast((e) => e.body)!.body.messages[0]).toEqual(greeting.messages[0]);
  }, 60_000);

  test("a chat turn runs on the Mac's model through the queue, with its notes after the message", async () => {
    const reply = await t.ask(t.mainChatId, "hello there");
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toBe("Hello from the Mac.");
    const call = llamaLog().findLast((e) => e.body)!.body;
    expect(call).toMatchObject({ id_slot: 0, cache_prompt: true, return_progress: true, model: "recommended", stream: true });
    // Cache-friendly: the turn's notes close the message.
    const last = JSON.stringify(call.messages.at(-1).content);
    expect(last.indexOf("hello there")).toBeLessThan(last.indexOf("<context>"));
    expect(last).toContain("Where the user is:\\n- Writing from their Mac");
    expect((await t.host.call("server.info", {})).model.status).toBe("ok");
  }, 60_000);

  test("a memory change reaches the model as a note, not as changed instructions", async () => {
    const system = () => JSON.stringify(llamaLog().findLast((e) => e.body)!.body.messages[0]);
    const before = system();
    await Bun.write(join(t.dirs.userDir, "memory/MEMORY.md"), "# MEMORY.md\n\n- Likes green tea\n");
    await t.ask(t.mainChatId, "noted?");
    expect(system()).toBe(before);
    const last = JSON.stringify(
      llamaLog()
        .findLast((e) => e.body)!
        .body.messages.at(-1).content,
    );
    expect(last).toContain("Memory updated: MEMORY.md");
    expect(last).toContain("+ - Likes green tea");
  }, 60_000);

  test("another chat takes the slot: the first chat's cache is saved, and restored when it comes back", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Other" });
    await t.ask(chat.id, "hi from another chat");
    await t.ask(t.mainChatId, "back here");
    const slots = llamaLog().filter((e) => e.action);
    // The chats' own caches, not the start every chat shares.
    const saved = slots.filter((s) => s.action === "save" && s.filename.startsWith("ses_")).map((s) => s.filename);
    const restored = slots.filter((s) => s.action === "restore").map((s) => s.filename);
    expect(saved.length).toBeGreaterThanOrEqual(2);
    expect(restored).toContain(saved[0]);
    // A deleted chat's cache goes with it.
    const session = t.app.services.chats.engineSession(chat.id, "opencode")!;
    const file = join(modelsDir(), "slots", `${session}.bin`);
    expect(existsSync(file)).toBe(true);
    await t.host.call("chats.delete", { chatId: chat.id });
    expect(existsSync(file)).toBe(false);
  }, 60_000);

  test("a skill pasted into a reply is taken out of it", async () => {
    const reply = await t.ask(t.mainChatId, "paste-skill please");
    expect(textOf(reply)).toBe("Hello.\n\nWant me to watch your mail?");
  }, 60_000);

  test("a reply that only thought until its limit: asked again thinking least; its thinking never enters the chat's history", async () => {
    const calls = llamaLog().length;
    const reply = await t.ask(t.mainChatId, "think-overflow please");
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toBe("Hello from the Mac.");
    const asked = llamaLog()
      .slice(calls)
      .filter((e) => e.body)
      .map((e) => e.body);
    expect(asked.map((b) => b.chat_template_kwargs?.enable_thinking)).toEqual([undefined, false]);
    // The next turn: its history has the second reply only, and it thinks as before.
    await t.ask(t.mainChatId, "and after that?");
    const next = llamaLog().findLast((e) => e.body)!.body;
    expect(JSON.stringify(next.messages)).not.toContain("I need to think");
    expect(JSON.stringify(next.messages)).toContain("Hello from the Mac.");
    expect(next.chat_template_kwargs?.enable_thinking).toBeUndefined();
    expect(next.think).toBeUndefined();
  }, 60_000);

  test("a crash is restarted once, silently; a second one ends the turn with our words", async () => {
    const before = llamaLog().filter((e) => e.started).length;
    const ok = await t.ask(t.mainChatId, "please crash-once");
    expect([ok.status, textOf(ok)]).toEqual(["complete", "Hello from the Mac."]);
    expect(llamaLog().filter((e) => e.started).length).toBe(before + 1);
    const reply = await t.ask(t.mainChatId, "please crash-now");
    expect(reply.status).toBe("error");
    expect(reply.error).toContain("ran out of memory");
    expect(llamaLog().filter((e) => e.started).length).toBeGreaterThanOrEqual(2);
  }, 90_000);

  test("Settings: the model in use can't be deleted; keep loaded; a model server's address is checked", async () => {
    await expect(t.host.call("localModel.delete", { id: "test" })).rejects.toThrow("in use");
    const { info: kept } = await t.host.call("localModel.setKeepLoaded", { on: false });
    expect(kept.localModel?.keepLoaded).toBe(false);
    await expect(t.host.call("localModel.setServer", { url: "http://models.example.com" })).rejects.toThrow("https");
    const { info: server } = await t.host.call("localModel.setServer", { url: "http://ollama:11434/", key: "sk-local" });
    expect(server.localModel?.server).toEqual({ url: "http://ollama:11434", hasKey: true });
    // The same address without a key keeps it; another address without one drops it.
    const { info: same } = await t.host.call("localModel.setServer", { url: "http://ollama:11434" });
    expect(same.localModel?.server?.hasKey).toBe(true);
    const { info: moved } = await t.host.call("localModel.setServer", { url: "http://other:11434" });
    expect(moved.localModel?.server).toEqual({ url: "http://other:11434", hasKey: false });
    expect(await t.app.services.settings.modelServerKey()).toBeUndefined();
    await t.host.call("localModel.setServer", { url: "http://ollama:11434/", key: "sk-local" });
    // The agent can never change it.
    expect(t.app.services.settings.file.value.localModel?.url).toBe("http://ollama:11434");
  }, 30_000);

  test("the context length: llama-server starts again with it, and the chat says so once", async () => {
    const { info } = await t.host.call("localModel.setContext", { tokens: 131_072 });
    expect(info.localModel?.context).toBe(131_072);
    expect(t.app.services.settings.file.value.localModel?.context).toBe(131_072);
    await t.ask(t.mainChatId, "hello again");
    const started = llamaLog().filter((e) => e.started);
    expect(started.at(-1)!.started.join(" ")).toContain("-c 131072 -np 1");
    const notes = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.flatMap((m) =>
      m.parts.flatMap((p) =>
        p.type === "card" && p.card === "notice" && p.notice?.text.includes("context length") ? [p.notice.text] : [],
      ),
    );
    expect(notes.length).toBe(1);
    // The same value again: nothing restarts, nothing is said.
    await t.host.call("localModel.setContext", { tokens: 131_072 });
    expect(llamaLog().filter((e) => e.started).length).toBe(started.length);
    // Each step restarts OpenCode or llama-server: about 30 s for all of them on a loaded CI runner.
  }, 120_000);

  test("a shorter context length: a long chat whose summary fails keeps the old one, and Settings says why", async () => {
    t.app.services.usage.generation(
      "opencode",
      { model: "test", startedAt: new Date(), endedAt: new Date(), usage: { input: 60_000, output: 100 }, text: "", toolCalls: [] },
      t.mainChatId,
    );
    // A summary that fails: the context stays, and Settings says why.
    await Bun.write(join(modelsDir(), "bad-summary"), "");
    await t.host.call("localModel.setContext", { tokens: 65_536 });
    await until(async () => !!t.app.services.localModel.info().contextError, 60_000);
    expect(t.app.services.localModel.info().contextError).toBe("Couldn't summarize a long chat, so the context length stays at 128K.");
    expect(t.app.services.settings.file.value.localModel?.context).toBe(131_072);
    rmSync(join(modelsDir(), "bad-summary"));
  }, 120_000);

  test("a shorter context length: a long chat is summarized on the longer one first, once, then the model starts again", async () => {
    const calls = llamaLog().length;
    // A reply under way in that chat: the chat is summarized once, after it (not by its turn and again by us).
    const replying = t.ask(t.mainChatId, "slow-reply please");
    await until(async () =>
      llamaLog()
        .slice(calls)
        .some((e) => JSON.stringify(e.body?.messages.at(-1) ?? "").includes("slow-reply")),
    );
    const { info: during } = await t.host.call("localModel.setContext", { tokens: 65_536 });
    expect([during.localModel?.summarizing, during.localModel?.context]).toEqual([true, 131_072]);
    await until(async () => t.app.services.settings.file.value.localModel?.context === 65_536, 60_000);
    expect(textOf(await replying)).toBe("Hello from the Mac.");
    expect(t.app.services.usage.context(t.mainChatId)?.compactions).toBe(1);
    await t.ask(t.mainChatId, "after the summary");
    const log = llamaLog();
    // The summary was asked of the model still at 128K; the next reply runs at 64K.
    const asked = log.findIndex((e, i) => i >= calls && e.body && JSON.stringify(e.body.messages.at(-1)).includes("structured summary"));
    const restarted = log.findIndex((e, i) => i >= calls && e.started?.join(" ").includes("-c 65536 -np 1"));
    expect(asked).toBeGreaterThan(-1);
    expect(restarted).toBeGreaterThan(asked);
    expect(log.findLast((e) => e.started)!.started.join(" ")).toContain("-c 65536 -np 1");
    expect(t.app.services.localModel.info().summarizing).toBeUndefined();
    expect(t.app.services.localModel.info().contextError).toBeUndefined();
  }, 120_000);

  // Seen with a model whose every summary reasoned until the output limit: the compaction failed, again and again.
  test("a summary that reaches the output limit: asked again thinking least, then KrewBot's checkpoint, and the chat goes on", async () => {
    await t.host.call("localModel.setContext", { tokens: 131_072 });
    await t.ask(t.mainChatId, "a long chat again");
    t.app.services.usage.generation(
      "opencode",
      { model: "test", startedAt: new Date(), endedAt: new Date(), usage: { input: 60_000, output: 100 }, text: "", toolCalls: [] },
      t.mainChatId,
    );
    await Bun.write(join(modelsDir(), "summary-overflow"), "");
    const calls = llamaLog().length;
    // The chat as a person waiting on it sees it: "summarizing" while the summary is asked and asked again, then nothing.
    const waits: (string | undefined)[] = [];
    const off = t.host.onEvent((e) => {
      if (e.type === "chat.upserted" && e.chat.id === t.mainChatId && e.chat.modelWait !== waits.at(-1)) waits.push(e.chat.modelWait);
    });
    t.app.services.chats.setBusy(t.mainChatId, true);
    await t.host.call("localModel.setContext", { tokens: 65_536 });
    await until(async () => t.app.services.settings.file.value.localModel?.context === 65_536, 60_000);
    // Cleared when the summary's answer is in, not only when the turn ends.
    expect(waits).toEqual(["summarizing", undefined]);
    t.app.services.chats.setBusy(t.mainChatId, false);
    off();
    expect(t.app.services.localModel.info().contextError).toBeUndefined();
    const summaries = llamaLog()
      .slice(calls)
      .filter((e) => e.body && JSON.stringify(e.body.messages.at(-1)).includes("structured summary"))
      .map((e) => e.body);
    expect(summaries.map((b) => [b.stream, b.max_tokens, b.chat_template_kwargs?.enable_thinking])).toEqual([
      [true, undefined, undefined],
      [true, 16_384, false],
    ]);
    rmSync(join(modelsDir(), "summary-overflow"));
    // The next reply reads KrewBot's checkpoint in place of a summary.
    expect(textOf(await t.ask(t.mainChatId, "after the checkpoint"))).toBe("Hello from the Mac.");
    expect(JSON.stringify(llamaLog().findLast((e) => e.body)!.body.messages)).toContain("too long to summarize");
  }, 180_000);

  // Seen in long chats: the model answered the conversation instead of summarizing it, and that answer took the older
  // turns' place.
  test("an answer to the conversation in a summary's place: asked again, then the latest turns kept", async () => {
    await t.host.call("localModel.setContext", { tokens: 131_072 });
    await t.ask(t.mainChatId, "a long chat once more");
    t.app.services.usage.generation(
      "opencode",
      { model: "test", startedAt: new Date(), endedAt: new Date(), usage: { input: 60_000, output: 100 }, text: "", toolCalls: [] },
      t.mainChatId,
    );
    await Bun.write(join(modelsDir(), "plain-summary"), "");
    const calls = llamaLog().length;
    await t.host.call("localModel.setContext", { tokens: 65_536 });
    await until(async () => t.app.services.settings.file.value.localModel?.context === 65_536, 60_000);
    expect(t.app.services.localModel.info().contextError).toBeUndefined();
    rmSync(join(modelsDir(), "plain-summary"));
    // Asked twice, no more: OpenCode took KrewBot's checkpoint.
    const summaries = llamaLog()
      .slice(calls)
      .filter((e) => e.body && JSON.stringify(e.body.messages.at(-1)).includes("structured summary"));
    expect(summaries).toHaveLength(2);
    expect(textOf(await t.ask(t.mainChatId, "after the plain summary"))).toBe("Hello from the Mac.");
    const next = JSON.stringify(llamaLog().findLast((e) => e.body)!.body.messages);
    expect(next).toContain("too long to summarize");
    expect(next).not.toContain("the code is CITRUS-7279");
  }, 180_000);

  test("your model server: Connect only lists its models; Save switches to it and says so in the chat", async () => {
    const auth: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        auth.push(req.headers.get("authorization"));
        return Response.json({ data: [{ id: "/Users/lee/models/Qwen3.5-9B-Q4_K_M.gguf" }, { id: "llama3" }] });
      },
    });
    const url = `http://127.0.0.1:${server.port}`;
    const notices = async () =>
      (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.flatMap((m) =>
        m.parts.flatMap((p) =>
          p.type === "card" && p.card === "notice" && p.notice?.text.includes("model server at") ? [p.notice.text] : [],
        ),
      );
    try {
      const { models } = await t.host.call("settings.listModels", { provider: "model-server", url: `${url}/`, key: "sk-new" });
      expect(models.map((m) => [m.id, m.name])).toEqual([
        ["/Users/lee/models/Qwen3.5-9B-Q4_K_M.gguf", "Qwen3.5-9B-Q4_K_M"],
        ["llama3", "llama3"],
      ]);
      // Only the key typed goes to a new address, never the saved one.
      await t.host.call("settings.listModels", { provider: "model-server", url });
      expect(auth).toEqual(["Bearer sk-new", null]);
      await expect(t.host.call("settings.listModels", { provider: "model-server", url: "http://models.example.com" })).rejects.toThrow(
        "https",
      );
      expect(t.app.services.settings.file.value.localModel?.url).toBe("http://ollama:11434");
      expect(await notices()).toEqual([]);

      // Save: the address, then the provider (as the apps do); one notice.
      await t.host.call("localModel.setServer", { url, key: "sk-new" });
      await t.host.call("settings.setModel", { provider: "model-server", model: "/Users/lee/models/Qwen3.5-9B-Q4_K_M.gguf" });
      expect(await notices()).toEqual([`The model is now your model server at 127.0.0.1:${server.port}.`]);
      await t.host.call("settings.setModel", { provider: "model-server", model: "llama3" });
      expect((await notices()).length).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 30_000);

  test("switching to another provider unloads the model", async () => {
    await t.host.call("settings.setModel", { provider: "opencode-free" });
    await until(async () => (await info()).state === "idle");
    expect(t.app.services.mcp.offeredNames()).toEqual(expect.arrayContaining(["browser_screenshot"]));
    // The chats' caches go with it.
    expect(readdirSync(join(modelsDir(), "slots"))).toEqual([]);
    rmSync(join(modelsDir(), "fake-llama.jsonl"), { force: true });
  }, 30_000);
});

describe("Run on this Mac with the shared start (model.stableContext)", () => {
  let s: TestServer;
  const log = () =>
    readFileSync(join(s.dirs.dataDir, "models", "fake-llama.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  beforeAll(async () => {
    const home = mkdtempSync(join(tmpdir(), "krewbot-start-"));
    mkdirSync(join(home, "Library/Application Support/KrewBot"), { recursive: true });
    writeFileSync(join(home, "Library/Application Support/KrewBot/settings.json"), JSON.stringify({ model: { stableContext: true } }));
    s = await startTestServer({
      // The fake is a Bun script. It cannot run as the packaged native model executable on a Mac.
      sandbox: false,
      home,
      configureModel: false,
      localModel: {
        hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
        binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
        // Not this machine's disk: below 20 GB free, no cache is saved.
        disk: () => ({ free: 100e9, total: 1000e9 }),
      },
    });
  }, 30_000);
  afterAll(() => s?.stop(), 30_000);

  test("setup reads the chats' start through a hidden turn; a new chat starts from it, with the same instructions and tools", async () => {
    await s.host.call("settings.setModel", { provider: "mac-local" });
    for (const end = Date.now() + 30_000; (await s.host.call("server.info", {})).localModel!.state !== "ready"; await Bun.sleep(100))
      if (Date.now() > end) throw new Error("not ready");
    const read = log().find((e) => e.completion)?.completion;
    expect(read).toMatchObject({ n_predict: 0 });
    expect(readdirSync(join(s.dirs.dataDir, "models", "start")).length).toBe(2);
    // The hidden turn shows nowhere.
    expect(log().some((e) => e.body)).toBe(false);

    const { chat } = await s.host.call("chats.create", { title: "New" });
    expect(textOf(await s.ask(chat.id, "hello there"))).toBe("Hello from the Mac.");
    expect(
      log()
        .filter((e) => e.action === "restore")
        .map((e) => e.filename),
    ).toEqual([expect.stringMatching(/^start-[0-9a-f]{16}-0\.bin$/)]);
    // The bytes read ahead are the start of what the chat's call renders: its instructions and tools.
    const body = log().findLast((e) => e.body).body;
    const system = body.messages.filter((m: { role: string }) => m.role === "system");
    const rendered = [
      ...system.map(
        (m: { content: unknown }) => `<system>${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}</system>`,
      ),
      `<tools>${JSON.stringify(body.tools ?? [])}</tools>`,
    ].join("");
    expect(read.text).toBe(`${rendered}<user>`);
  }, 60_000);

  // A small context: OpenCode summarizes the hidden turn before it sends the start (the start alone is past its
  // summary point). That summary waited for the model to be ready, which waited for the read: nothing moved, and the
  // chats waited for good.
  // At 32K OpenCode once summarized the hidden turn before its first call, and the load waited for good (the gate's
  // side: test/unit/local-model.test.ts, "a hidden turn that sends something else first"). Now it isn't summarized.
  test("at a small context the start is read ahead too; a message sent while it loads stops, and chats go on", async () => {
    const before = readdirSync(join(s.dirs.dataDir, "models", "start")).sort();
    await s.host.call("localModel.setContext", { tokens: 32_768 });
    const { chat } = await s.host.call("chats.create", { title: "While it loads" });
    // Stop during the load: the turn ends at once.
    const { message } = await s.host.call("messages.send", { chatId: chat.id, text: "hello while loading" });
    expect((await s.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await s.host.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.chatId === chat.id && e.message.id !== message.id && e.message.status !== "streaming",
      10_000,
    );
    for (const end = Date.now() + 20_000; (await s.host.call("server.info", {})).localModel!.state !== "ready"; await Bun.sleep(100))
      if (Date.now() > end) throw new Error("the model never got ready");
    expect(textOf(await s.ask(chat.id, "hello again"))).toBe("Hello from the Mac.");
    // The start at this context, read ahead and saved.
    const after = readdirSync(join(s.dirs.dataDir, "models", "start"));
    expect(after.filter((f) => !before.includes(f)).length).toBe(2);
  }, 60_000);
});
