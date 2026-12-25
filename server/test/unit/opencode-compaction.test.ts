// OpenCode's compaction summary (design §6): context for the model, not something the agent said. It must not
// stream into the chat; it's kept as the hidden checkpoint. OpenCode 2 sends it whole, in one event.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

function engineWithTurn() {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: "/usr/bin/false",
    provider: () => "opencode-free",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never);
  const shown: string[] = [];
  const checkpoints: string[] = [];
  const turn = {
    sink: {
      textDelta: (_k: string, t: string) => shown.push(t),
      toolStarted() {},
      toolFinished() {},
      checkpoint: (s: string) => checkpoints.push(s),
      session() {},
    },
    emitted: new Map(),
    toolNames: new Map(),
    tools: new Map(),
    steps: new Map(),
    end() {},
  };
  (engine as any).turns.set("ses1", turn);
  const send = (type: string, data: object) => (engine as any).onEvent({ type, created: 1, data: { sessionID: "ses1", ...data } });
  return { engine, send, shown, checkpoints };
}

test("the compaction summary isn't shown, and becomes the checkpoint", () => {
  const { send, shown, checkpoints } = engineWithTurn();
  send("session.compaction.started", { reason: "auto" });
  send("session.compaction.delta", { delta: "Summary: the user asked" });
  expect(checkpoints).toEqual([]); // not before it's written
  send("session.compaction.ended", { reason: "auto", text: "Summary: the user asked about their flights." });
  expect(shown).toEqual([]);
  expect(checkpoints).toEqual(["Summary: the user asked about their flights."]);

  // The reply after it still streams as usual; a block's full text only adds what the deltas missed.
  send("session.text.delta", { assistantMessageID: "a2", ordinal: 0, delta: "Here are" });
  send("session.text.ended", { assistantMessageID: "a2", ordinal: 0, text: "Here are your flights." });
  expect(shown.join("")).toBe("Here are your flights.");
});

test("a model the person runs gets no background summary beside a step; a provider's model keeps it", () => {
  const configFor = (provider: string, context?: number) => {
    const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
    const engine = new OpenCodeEngine({
      stateDir: join(dir, "state"),
      runDir: join(dir, "run"),
      pluginDir: join(dir, "plugin"),
      configDir: join(dir, "opencode-config"),
      executable: "/usr/bin/false",
      provider: () => provider,
      fastModel: () => undefined,
      mcpCatalogToken: "t",
      ...(context ? { localContext: () => context } : {}),
    } as never);
    (engine as any).bridge = { port: 1 };
    return (engine as any).config({ model: "m", modelEndpoint: { baseUrl: "http://127.0.0.1:1/model", token: "t" } });
  };
  // One call at a time on this Mac: the summary would make the step wait while it reads the whole chat again.
  expect(configFor("mac-local").compaction).toEqual({ background: false });
  expect(configFor("model-server").compaction).toEqual({ background: false });
  expect(configFor("anthropic").compaction).toBeUndefined();
  // At 48K a summary keeps a third of the chat's room word for word (OpenCode's 15,000 left it at its compaction
  // point, so the next reply was summarized again); at 32K and from 64K, OpenCode's own. Under 64K OpenCode keeps a
  // reply and a margin free below the real window (its buffer), in place of its own 16k.
  expect(configFor("mac-local", 49_152).compaction).toEqual({ background: false, keep: { tokens: 7_971 }, buffer: 10_240 });
  expect(configFor("model-server", 49_152).compaction).toEqual({ background: false, keep: { tokens: 7_971 }, buffer: 10_240 });
  expect(configFor("mac-local", 32_768).compaction).toEqual({ background: false, buffer: 6_144 });
  expect(configFor("mac-local", 32_768).providers["mac-local"].models.m.limit).toEqual({ context: 32_768, output: 4096 });
  for (const context of [65_536, 131_072]) {
    expect(configFor("mac-local", context).compaction).toEqual({ background: false });
    expect(configFor("mac-local", context).providers["mac-local"].models.m.limit).toEqual({ context, output: 8192 });
  }
  // A provider's model: nothing of the local window, whatever it is.
  for (const context of [undefined, 32_768, 49_152, 65_536])
    for (const provider of ["anthropic", "claude-subscription", "openai", "openrouter"]) {
      const config = configFor(provider, context);
      expect(config.compaction).toBeUndefined();
      const plain = (c: unknown) => JSON.stringify(c).replace(/lm-oc-[^/"]+/g, "dir");
      expect(plain(config)).toBe(plain(configFor(provider)));
    }
});

test("an interrupted automatic summary cannot replace the checkpoint", () => {
  const { engine, send, checkpoints } = engineWithTurn();
  send("session.compaction.started", { reason: "auto" });
  engine.localTurn("ses1")!.terminalError = "stream ended early";
  send("session.compaction.ended", { reason: "auto", text: "partial" });
  expect(checkpoints).toEqual([]);
});

test("an interrupted requested summary stays failed even if OpenCode emits an end event", async () => {
  const { engine, send, checkpoints } = engineWithTurn();
  (engine as any).turns.clear();
  (engine as any).ensureRunning = async () => ({
    proc: { exited: new Promise(() => {}) },
    client: {
      session: {
        compact: async () => {
          engine.localTurn("ses1")!.terminalError = "stream ended early";
          send("session.compaction.ended", { reason: "manual", text: "partial" });
        },
      },
    },
  });
  const result = await engine.compact({ sessionId: "ses1", signal: new AbortController().signal } as never);
  expect(result).toEqual({ ok: false, error: "stream ended early" });
  expect(checkpoints).toEqual([]);
  expect(engine.localTurn("ses1")).toBeUndefined();
});

// Seen in a test at a small context: OpenCode's next ordinary request came before the summary's end event, was taken
// for a summary, and its answer was replaced by an empty checkpoint.
test("on a model the person runs, a session's next ordinary request ends its summary, even before the end event", async () => {
  const { engine, send } = engineWithTurn();
  let provider = "mac-local";
  (engine as any).opts.provider = () => provider;
  (engine as any).turns.get("ses1").req = { chatId: "c1", signal: new AbortController().signal };
  const context = (body: object) =>
    (engine as any).onBridge(
      new Request("http://127.0.0.1/context", {
        method: "POST",
        headers: { "x-krewbot-bridge": (engine as any).bridgeSecret },
        body: JSON.stringify(body),
      }),
    );
  await context({ sessionID: "ses1", compaction: true });
  expect(engine.isCompacting("ses1")).toBe(true);
  await context({ sessionID: "ses1" });
  expect(engine.isCompacting("ses1")).toBe(false);
  // Another session's request leaves a summary going.
  await context({ sessionID: "ses1", compaction: true });
  await context({ sessionID: "ses2" });
  expect(engine.isCompacting("ses1")).toBe(true);
  send("session.compaction.ended", { reason: "auto", text: "Summary." });
  expect(engine.isCompacting("ses1")).toBe(false);
  // A provider's model: its summary runs beside a step, so a step's request leaves it going, as before.
  provider = "anthropic";
  await context({ sessionID: "ses1", compaction: true });
  await context({ sessionID: "ses1" });
  expect(engine.isCompacting("ses1")).toBe(true);
});
