// OpenCode Zen refuses the free models (HTTP 429 FreeUsageLimitError). The reply says their messages are used up and
// when they come back, a card under it shows that time and offers Sign in with Claude / ChatGPT, and a hosted assistant's next heartbeat says so
// (`freeLimit: true`, once per refusal) so the cloud warns the owner. The engine's mapping of OpenCode's error is
// test/unit/opencode-free-limit.test.ts; here OpenCode's turn is stood in for, the rest runs for real.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeLimitOutcome, OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import type { TurnOutcome } from "../../src/runtime/types.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { kvGet, kvSet } from "../../src/db/database.ts";
import { startFakeGateway, type FakeGateway } from "../support/fake-gateway.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { stays, until } from "../support/wait.ts";

const realRunTurn = OpenCodeEngine.prototype.runTurn;
let refuse = true;
/** Zen's retry-after for the next refusal (it can move on: a rolling window). */
let retryAfterMs = 3_600_000;
const dirs: string[] = [];

beforeAll(() => {
  OpenCodeEngine.prototype.runTurn = async function (): Promise<TurnOutcome> {
    return refuse ? freeLimitOutcome({ retryAfterMs }) : { ok: true };
  };
});
afterAll(() => {
  OpenCodeEngine.prototype.runTurn = realRunTurn;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Sends a message and waits for the reply that failed and the system message after it. */
async function refusedTurn(t: TestServer) {
  const { chat } = await t.host.call("chats.create", { title: "Free" });
  await t.host.call("messages.send", { chatId: chat.id, text: "hello" });
  const card = await t.host.waitFor(
    (e) =>
      e.type === "message.upserted" &&
      e.message.chatId === chat.id &&
      e.message.parts.some((p) => p.type === "card" && p.card === "free_limit"),
    30_000,
  );
  if (card.type !== "message.upserted") throw new Error("unreachable");
  const reply = t.app.services.chats.listMessages(chat.id).messages.find((m) => m.author === "agent");
  return { chat, reply, card: card.message };
}

describe("on the Mac (not hosted)", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
    await t.host.call("settings.setModel", { provider: "opencode-free" });
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  test.each(["empty", "waiting", "partial", "handback"])("a free limit on wake preserves the answer (%s)", async (mode) => {
    const { chat } = await t.host.call("chats.create", { title: "Flights" });
    const stub = OpenCodeEngine.prototype.runTurn;
    OpenCodeEngine.prototype.runTurn = async function (req, sink) {
      if (req.chatId !== chat.id) return stub.call(this, req, sink);
      if (req.live?.wake) {
        if (mode === "waiting") {
          sink.waiting?.(true);
          sink.waiting?.(false);
        }
        if (mode === "partial") sink.textDelta("answer", "I found a flight.");
        return stub.call(this, req, sink);
      }
      const host = req.live!.workers!;
      const task = { taskId: "flight-search", person: "" };
      const worker = host.started({ ...task, title: "Flights", brief: "Private instructions" });
      sink.textDelta("intro", "Checking flights.");
      worker.sink.textDelta("result", "The cheapest flight is 89 euros.");
      if (mode === "handback") {
        t.app.services.chats.addMessage(worker.chatId, "agent", [{ type: "text", text: "Redundant handback reply" }], "complete");
      }
      worker.end("completed", "");
      host.woke([task]);
      return { ok: true };
    };
    try {
      await t.ask(chat.id, "Find flights");
      const replies = () => t.app.services.chats.listMessages(chat.id).messages;
      await until("limit card", () => replies().some((m) => m.parts.some((p) => p.type === "card" && p.card === "free_limit")), 3000);
      const visible = replies().filter((m) => m.author === "agent");
      if (mode === "partial") {
        expect(JSON.stringify(visible)).toContain("I found a flight.");
        expect(JSON.stringify(visible)).not.toContain("89 euros");
      } else expect(JSON.stringify(visible)).toContain("89 euros");
      expect(JSON.stringify(visible)).not.toContain("Redundant handback reply");
      expect(JSON.stringify(visible)).not.toContain("Private instructions");
    } finally {
      OpenCodeEngine.prototype.runTurn = stub;
    }
  });

  test("the reply says the free messages are used up and when they come back, with no upsell; the card has the time", async () => {
    const before = Date.now();
    const { reply, card } = await refusedTurn(t);
    expect(reply?.status).toBe("error");
    expect(reply?.error).toMatch(
      /^The free models' messages are used up for now, so I can't answer\. They should come back around .+ \(in about 1 hour\); if not, try again later\. Your message is kept: once they're back, send anything/,
    );
    expect(reply?.error).not.toMatch(/OpenCode Go|subscribe|busy/i);
    expect(card.author).toBe("system");
    const part = card.parts[0] as { card: string; limit?: { resetsAt?: number } };
    expect(part.card).toBe("free_limit");
    expect(part.limit!.resetsAt! - before).toBeGreaterThanOrEqual(3_590_000);
  }, 60_000);
  test("nothing of KrewBot's own calls the free models before their time; a later refusal's later time reaches the earlier card", async () => {
    // The background passes wait, as for any provider's limit (each refused call can push Zen's time back).
    expect(await t.app.services.checkIn!.runMissedMorning()).toEqual({ ran: false, reason: "no_model" });
    const { chat } = await t.host.call("chats.create", { title: "Twice" });
    const cards = () =>
      t.app.services.chats
        .listMessages(chat.id)
        .messages.flatMap((m) => m.parts)
        .filter((p): p is Extract<typeof p, { type: "card" }> => p.type === "card" && p.card === "free_limit");
    await t.host.call("messages.send", { chatId: chat.id, text: "first" });
    await t.app.services.turns.idle(chat.id);
    retryAfterMs = 7_200_000;
    await t.host.call("messages.send", { chatId: chat.id, text: "second" });
    await t.app.services.turns.idle(chat.id);
    const times = cards().map((c) => c.limit!.resetsAt!);
    expect(times).toHaveLength(2);
    expect(Math.abs(times[0]! - times[1]!)).toBeLessThan(5_000);
    expect(times[0]! - Date.now()).toBeGreaterThan(7_100_000);
    retryAfterMs = 3_600_000;
  }, 60_000);
  test("refused again after the time they gave had passed: maybe not until tomorrow, no time, earlier cards too", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Overdue" });
    const cards = () =>
      t.app.services.chats
        .listMessages(chat.id)
        .messages.flatMap((m) => m.parts)
        .filter((p): p is Extract<typeof p, { type: "card" }> => p.type === "card" && p.card === "free_limit");
    await t.host.call("messages.send", { chatId: chat.id, text: "first" });
    await t.app.services.turns.idle(chat.id);
    expect(cards()[0]!.limit!.overdue).toBeUndefined();
    // The time that refusal gave has passed.
    const [provider] = String(kvGet(t.app.services.db, "model.limitedUntil")).split(" ");
    kvSet(t.app.services.db, "model.limitedUntil", `${provider} ${Date.now() - 60_000}`);
    await t.host.call("messages.send", { chatId: chat.id, text: "second" });
    await t.app.services.turns.idle(chat.id);
    const reply = t.app.services.chats
      .listMessages(chat.id)
      .messages.filter((m) => m.author === "agent")
      .at(-1);
    expect(reply?.error).toMatch(/They may not be back until tomorrow, so try again later\. Your message is kept/);
    expect(reply?.error).not.toMatch(/should come back around/);
    expect(cards().map((c) => c.limit)).toEqual([
      { provider: "Free models", kind: "usage", overdue: true },
      { provider: "Free models", kind: "usage", overdue: true },
    ]);
    // Background passes still wait for the new time.
    expect(await t.app.services.checkIn!.runMissedMorning()).toEqual({ ran: false, reason: "no_model" });
  }, 60_000);
});

describe("hosted", () => {
  let gw: FakeGateway;
  let t: TestServer;
  beforeAll(async () => {
    const key = await generateIdentity();
    gw = startFakeGateway({ aid: key.id, publicJwk: key.publicJwk, generation: 1, pendingGeneration: null });
    const dir = mkdtempSync(join(tmpdir(), "krewbot-machine-"));
    dirs.push(dir);
    const files = { identityFile: join(dir, "identity"), policyFile: join(dir, "policy.json"), generationFile: join(dir, "generation") };
    writeFileSync(files.identityFile, JSON.stringify(await crypto.subtle.exportKey("jwk", key.privateKey)));
    writeFileSync(files.policyFile, JSON.stringify({ enforced: { gateway: { url: gw.url, idleMinutes: 15 } } }));
    writeFileSync(files.generationFile, "1\n");
    t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100 });
    await t.host.call("settings.setModel", { provider: "opencode-free" });
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
    gw?.stop();
  }, 30_000);

  test("no refusal: heartbeats carry no freeLimit", async () => {
    await until("heartbeats", () => gw.of("lm-heartbeat").length >= 2);
    expect(gw.of("lm-heartbeat").every((c) => c.freeLimit === undefined)).toBe(true);
  });

  test("a refusal: the same message and card, and the next heartbeat says freeLimit once", async () => {
    const before = gw.of("lm-heartbeat").length;
    const { reply } = await refusedTurn(t);
    expect(reply?.error).toContain("The free models' messages are used up for now");
    await until("a heartbeat with freeLimit", () =>
      gw
        .of("lm-heartbeat")
        .slice(before)
        .some((c) => c.freeLimit === true),
    );
    // Said once: the heartbeats after it don't repeat it until the next refusal.
    const flagged = gw.of("lm-heartbeat").length;
    await until("two more heartbeats", () => gw.of("lm-heartbeat").length >= flagged + 2);
    expect(
      gw
        .of("lm-heartbeat")
        .slice(before)
        .filter((c) => c.freeLimit === true),
    ).toHaveLength(1);
    expect(gw.refused.filter((r) => r.kind === "lm-heartbeat")).toEqual([]);
  }, 60_000);

  test("a turn that works raises nothing", async () => {
    refuse = false;
    const before = gw.of("lm-heartbeat").length;
    const { chat } = await t.host.call("chats.create", { title: "Works" });
    await t.host.call("messages.send", { chatId: chat.id, text: "hello" });
    await stays(
      "a freeLimit heartbeat",
      () =>
        gw
          .of("lm-heartbeat")
          .slice(before)
          .some((c) => c.freeLimit === true),
      2500,
    );
    expect(t.app.services.chats.listMessages(chat.id).messages.some((m) => m.parts.some((p) => p.type === "card"))).toBe(false);
  }, 30_000);
});
