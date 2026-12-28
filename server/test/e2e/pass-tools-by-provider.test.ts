// The ideas pass, the after-chat memory pass and the nightly tidy keep their requests short (only their own tools, or
// none) on every provider but OpenCode's free models. There they keep the usual list, the engine's own tools included,
// and the guard refuses those tools as before. The free models are reached by OpenCode itself, not through our
// proxy, so the engine's request is recorded where KrewBot hands it to OpenCode. Every provider's flag is checked too.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { kvSet } from "../../src/db/database.ts";
import { NIGHT_CURSOR } from "../../src/memory/night.ts";
import { contextTools, OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import { PROVIDERS } from "../../src/runtime/providers.ts";
import type { TurnOutcome, TurnRequest, TurnSink } from "../../src/runtime/types.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

type Kind = "ideas" | "memory" | "tidy" | "chat";
const seen: Array<{ kind: Kind; req: TurnRequest }> = [];
const kindOf = (req: TurnRequest): Kind =>
  req.prompt.includes("Pull the lasting facts about the user")
    ? "memory"
    : req.prompt.includes("Tidy the memory of a KrewBot")
      ? "tidy"
      : /idea_add/.test(req.prompt)
        ? "ideas"
        : "chat";

const realRunTurn = OpenCodeEngine.prototype.runTurn;
beforeAll(() => {
  OpenCodeEngine.prototype.runTurn = async function (req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    const kind = kindOf(req);
    seen.push({ kind, req });
    if (kind === "memory") {
      // One fact from the message, so the nightly tidy has something to do.
      const id = /id="?([\w-]+)"?[^\n]*\n[^\n]*I'm vegetarian/.exec(req.prompt)?.[1] ?? "";
      const fact = {
        type: "preference",
        confidence: "high",
        text: "Vegetarian",
        page: "USER.md",
        quote: "I'm vegetarian.",
        message_id: id,
      };
      sink.textDelta("a", JSON.stringify([fact]));
    } else sink.textDelta("a", kind === "tidy" ? "{}" : "OK");
    return { ok: true };
  };
});
afterAll(() => {
  OpenCodeEngine.prototype.runTurn = realRunTurn;
});

/** The engine's own tools the request lists, and whether our idea tools are switched off for it. */
const shape = (req: TurnRequest) => ({
  builtin: contextTools(req).builtin.length > 0,
  ideaToolsOff: (req.hiddenTools ?? []).some((n) => n.startsWith("idea_")),
  bare: !!req.bare,
});

/** Runs the three passes on `provider`; the request of each. */
async function passes(provider: "opencode-free" | "anthropic") {
  const t: TestServer = await startTestServer(provider === "anthropic" ? { provider } : {});
  try {
    if (provider === "opencode-free") await t.host.call("settings.setModel", { provider });
    seen.length = 0;
    const { chat } = await t.host.call("chats.create", { title: "Food" });
    await t.ask(chat.id, "I'm vegetarian.");
    await t.app.services.memoryPass!.run();
    kvSet(t.app.services.db, NIGHT_CURSOR, "0");
    await t.app.services.nightPass!.run();
    await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    kvSet(t.app.services.db, "checkIn.lastDay", new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(Date.now()));
    await t.app.services.ideasPass.tick();
    await until("the three passes", () => ["memory", "tidy", "ideas"].every((k) => seen.some((s) => s.kind === k)));
    return Object.fromEntries(seen.filter((s) => s.kind !== "chat").map((s) => [s.kind, shape(s.req)]));
  } finally {
    await t.stop();
  }
}

describe("the passes' tool lists, by provider", () => {
  test("OpenCode's free models: the usual list, the engine's own tools included; the ideas pass keeps its idea tools", async () => {
    expect(await passes("opencode-free")).toEqual({
      memory: { builtin: true, ideaToolsOff: true, bare: false },
      tidy: { builtin: true, ideaToolsOff: true, bare: false },
      ideas: { builtin: true, ideaToolsOff: false, bare: false },
    });
  }, 120_000);

  test("an API key (hosted paid): only the pass's own tools, none of the engine's", async () => {
    expect(await passes("anthropic")).toEqual({
      memory: { builtin: false, ideaToolsOff: true, bare: true },
      tidy: { builtin: false, ideaToolsOff: true, bare: true },
      ideas: { builtin: false, ideaToolsOff: false, bare: true },
    });
  }, 120_000);

  test("only the free models keep the usual list: a model on this Mac, a model server, ChatGPT and Claude plans, API keys don't", () => {
    expect(
      Object.values(PROVIDERS)
        .filter((p) => p.passesListTools)
        .map((p) => p.id),
    ).toEqual(["opencode-free"]);
  });
});
