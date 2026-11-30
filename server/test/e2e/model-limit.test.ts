// model-limits L1–L4 end to end: the provider refusing for a limit, through the real engines (Claude Code on a
// Claude plan, OpenCode on an API key) and the scripted model answering as the provider does. The reply says in
// our words who refused and when it lifts, at once (not after the engine's retries), a model_limit card says it
// too, and the background passes wait until then. The mapping of every provider's shape is test/unit/model-limit.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Message } from "../../src/protocol/models.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

/** Sends a message; the failed reply and the card after it. */
async function limitedTurn(t: TestServer, text: string) {
  const { chat } = await t.host.call("chats.create", { title: text });
  const started = Date.now();
  await t.host.call("messages.send", { chatId: chat.id, text });
  const card = await t.host.waitFor(
    (e) =>
      e.type === "message.upserted" &&
      e.message.chatId === chat.id &&
      e.message.parts.some((p) => p.type === "card" && p.card === "model_limit"),
    90_000,
  );
  if (card.type !== "message.upserted") throw new Error("unreachable");
  const reply = t.app.services.chats.listMessages(chat.id).messages.find((m: Message) => m.author === "agent");
  return { reply, card: card.message.parts[0] as { limit?: unknown }, tookMs: Date.now() - started };
}

describe("a Claude plan over its usage limit (the Claude engine)", () => {
  let t: TestServer;
  const resetS = Math.floor(Date.now() / 1000) + 2 * 3600;
  beforeAll(async () => {
    t = await startTestServer();
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  test("the reply names the plan and when it resets; the card says so; check-ins wait", async () => {
    // What Anthropic answers a subscription past its five-hour limit.
    const refuse = {
      status: 429,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(resetS),
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "anthropic-ratelimit-unified-5h-reset": String(resetS),
      },
      body: { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } },
    };
    t.fake.route = () => ({ refuse });
    const { reply, card, tookMs } = await limitedTurn(t, "hello");
    expect(reply?.status).toBe("error");
    expect(reply?.error).toMatch(
      /^Your Claude subscription has reached its usage limit, so I can't answer right now\. It resets at .+ \(in about 2 hours\)\.$/,
    );
    expect(reply?.error).not.toContain("exceed your account");
    expect(card.limit).toEqual({ provider: "Claude subscription", kind: "usage", resetsAt: resetS * 1000 });
    expect(tookMs).toBeLessThan(60_000);
    // The background passes wait for the reset.
    expect(await t.app.services.checkIn!.runMissedMorning()).toEqual({ ran: false, reason: "no_model" });
    t.fake.route = undefined;
  }, 120_000);
});

describe("an API key over its rate limit for long (the OpenCode engine)", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer({ provider: "anthropic" });
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  test("not waited out on OpenCode's retries: the turn ends at once and says when to try again", async () => {
    const refuse = {
      status: 429,
      headers: { "retry-after": "900" },
      body: {
        type: "error",
        error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" },
      },
    };
    t.fake.route = () => ({ refuse });
    const { reply, card, tookMs } = await limitedTurn(t, "hi");
    expect(reply?.error).toMatch(
      /^Anthropic API is refusing requests for now \(too many at once\), so I can't answer right now\. Try again at .+ \(in 15 minutes\)\.$/,
    );
    expect(card.limit).toMatchObject({ provider: "Anthropic API", kind: "rate" });
    expect(tookMs).toBeLessThan(60_000);
    t.fake.route = undefined;
  }, 120_000);
});
