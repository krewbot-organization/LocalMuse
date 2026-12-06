// Bug reports (design §21, decisions of 2026-11-17): the agent asks the server whether it may offer one (one per
// problem a day, none within an hour), opens the card only after the user's yes (or their own request), and Send
// uploads a report of its own, masked and signed, even with conversation sharing off. Not now, a failed upload and
// the switch in Settings, end to end with a scripted model.
// This file: a long chat's report. The others: bug-reports-asking, bug-reports-card.
import { describe, expect, test } from "bun:test";
import { SAME_PROBLEM_MS } from "../../src/telemetry/bug-reports.ts";
import { attr, call, card, phone, reportCards, reports, s, t, useBugReportServer } from "../support/bug-reports-fixture.ts";

useBugReportServer();

describe("the card", () => {
  test("a long chat still fits one upload: the oldest messages are left out", async () => {
    s.now += SAME_PROBLEM_MS;
    // Quotes, line breaks and non-Latin text grow when escaped; each message is clipped to 1200 characters.
    for (let i = 0; i < 12; i++) {
      t.fake.enqueue({ text: `"\n`.repeat(1000) });
      await t.ask(t.mainChatId, "東京の天気について教えて。".repeat(150));
    }
    const opened = await call({ action: "open", problem: "long-chat", summary: "Long chat.", userAsked: true }, "send a bug report");
    expect(opened.isError).toBe(false);
    const m = (await reportCards()).at(-1)!;
    const sent = (await phone.call("bugReport.send", { messageId: m.id })).message;
    expect(card(sent).done).toBe(true);
    const input = JSON.parse(attr(reports()[0]!, "langfuse.observation.input") as string) as { messages: unknown[] };
    expect(input.messages.length).toBeGreaterThan(0);
    expect(input.messages.length).toBeLessThan(20);
  }, 120_000);
});
