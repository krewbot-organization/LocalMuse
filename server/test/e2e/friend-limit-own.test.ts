// A friend session the model refuses for a limit doesn't make the owner's own background passes wait: friends pause on
// their own, and their retries (every 15 minutes, for days) would keep pushing the wait back. The owner's check-in still
// runs. Any other hidden run's refusal still makes the passes wait. The real server on a fixed clock; the engine's
// refusal is stubbed where KrewBot gets it (OpenCode's free models' outcome, and another provider's limit).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { kvGet, kvSet } from "../../src/db/database.ts";
import { ANSWER_TOOLS } from "../../src/friends/answer.ts";
import { ClaudeEngine } from "../../src/runtime/claude/claude-engine.ts";
import { freeLimitOutcome } from "../../src/runtime/opencode/opencode-engine.ts";
import type { TurnOutcome, TurnRequest, TurnSink } from "../../src/runtime/types.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone; // the check-in uses the server's own time zone
const now = localToInstant("2027-11-12T09:00", TZ);
let t: TestServer;

const REFUSALS: Record<string, () => Extract<TurnOutcome, { ok: false }>> = {
  "the free models": () => freeLimitOutcome(undefined, now),
  "a provider's limit": () => ({
    ok: false,
    cancelled: false,
    error: "limit",
    code: "model_limit",
    limit: { kind: "usage", resetsAt: now + 5 * 3600_000 },
  }),
};
/** The refusal the engine gives the next runs, or none. */
let refusing: (() => TurnOutcome) | undefined;

const realRunTurn = ClaudeEngine.prototype.runTurn;
beforeAll(async () => {
  ClaudeEngine.prototype.runTurn = function (req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    return refusing ? Promise.resolve(refusing()) : realRunTurn.call(this, req, sink);
  };
  t = await startTestServer({ clock: () => now });
  await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
}, 60_000);
afterAll(async () => {
  ClaudeEngine.prototype.runTurn = realRunTurn;
  await t?.stop();
}, 30_000);

/** A hidden run the model refuses: a friend session's (as friends/answer.ts runs one) or another's. */
async function refusedRun(friends: boolean, refusal: () => TurnOutcome) {
  refusing = refusal;
  try {
    return await t.app.services.turns.runHidden({
      chatId: friends ? "friend:conversation" : t.app.services.chats.mainChatId(),
      prompt: "A question.",
      timeZone: TZ,
      untraced: true,
      ...(friends ? { source: "friends" as const, onlyTools: ANSWER_TOOLS, refuse: () => "only the friend_ tools" } : {}),
    });
  } finally {
    refusing = undefined;
  }
}
const limited = () => kvGet(t.app.services.db, "model.limitedUntil");

for (const [name, refusal] of Object.entries(REFUSALS)) {
  describe(name, () => {
    test("a refused friend session, and its retries, leave the owner's passes alone; the check-in runs", async () => {
      // Each time the day's first check-in (the morning pass, which always calls the model).
      kvSet(t.app.services.db, "checkIn.lastSlot", "0");
      kvSet(t.app.services.db, "checkIn.lastDay", "");
      for (let i = 0; i < 3; i++) expect((await refusedRun(true, refusal)).code).toBe(refusal().code);
      expect(limited()).toBeUndefined();
      expect(t.app.services.checkIn.nextDueAt()).toBe(now);
      expect(await t.app.services.checkIn.tick()).toMatchObject({ ran: true, ok: true });
    });

    test("another hidden run's refusal still makes the passes wait", async () => {
      expect((await refusedRun(false, refusal)).code).toBe(refusal().code);
      expect(limited()).toBeDefined();
      t.app.services.db.query("DELETE FROM kv WHERE key = 'model.limitedUntil'").run();
    });
  });
}
