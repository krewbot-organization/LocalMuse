// Bug reports (design §21, decisions of 2026-11-17): the agent asks the server whether it may offer one (one per
// problem a day, none within an hour), opens the card only after the user's yes (or their own request), and Send
// uploads a report of its own, masked and signed, even with conversation sharing off. Not now, a failed upload and
// the switch in Settings, end to end with a scripted model.
// This file: the card. The others: bug-reports-asking, bug-reports-long-chat.
import { describe, expect, test } from "bun:test";
import { logger } from "../../src/core/log.ts";
import { ANY_PROBLEM_MS, SAME_PROBLEM_MS } from "../../src/telemetry/bug-reports.ts";
import { attr, call, card, phone, reportCards, reports, s, t, uploads, useBugReportServer } from "../support/bug-reports-fixture.ts";

useBugReportServer();

describe("the card", () => {
  test("after a yes: the card shows the summary; Send uploads it with the note, even with sharing off", async () => {
    s.now += SAME_PROBLEM_MS;
    // A friend's side-chat note in the chat: their words never leave in a report (friends.md, 2026-11-25).
    t.app.services.chats.addMessage(t.mainChatId, "system", [
      { type: "text", text: "From the side chat with Marco's assistant:\n> Marco's surprise party plans", from: "friend" },
    ]);
    // An attachment leaves as its kind and size, never its name (design §21, "Bug reports").
    t.app.services.chats.addMessage(t.mainChatId, "user", [
      { type: "attachment", attachmentId: crypto.randomUUID(), name: "Passport scan.jpeg", mime: "image/jpeg", size: 1500, kind: "image" },
    ]);
    await call({ action: "may_ask", problem: "browser-stuck" }, "my browser task hung");
    logger("browser").warn("the browser task timed out", { account: "lee@example.com", url: "https://example.com/cb?code=abc123" });
    const opened = await call(
      {
        action: "open",
        // On the yes the agent names it differently: the card is still the one it asked about.
        problem: "browser hang",
        summary: "The browser task hung on a page that never loaded. sk-ant-api03-SECRETSECRETSECRET",
      },
      "yes send it",
    );
    expect(opened.isError).toBe(false);
    const [m] = await reportCards();
    expect(card(m!)).toMatchObject({ card: "bug_report", bugReport: { problem: "browser-stuck" } });
    expect(card(m!).done).toBeUndefined();

    // "See what's sent": the same messages and log lines Send sends, masked.
    const { report: shown } = await phone.call("bugReport.preview", { messageId: m!.id });
    expect(shown.messages.some((x) => x.author === "user" && x.text.includes("my browser task hung"))).toBe(true);
    expect(shown.log.find((l) => l.includes("timed out"))).toContain("[EMAIL]");
    expect(shown.messages.some((x) => x.text === "[a friend's reply, not included]")).toBe(true);
    expect(JSON.stringify(shown.messages)).not.toContain("surprise party");
    expect(shown.messages.some((x) => x.text === "[attachment: photo, 1 KB]")).toBe(true);
    expect(JSON.stringify(shown.messages)).not.toContain("Passport");
    expect(uploads.flat()).toHaveLength(0);

    // The ingestor is down: the card stays, so Send can be pressed again.
    s.answer = 503;
    await expect(phone.call("bugReport.send", { messageId: m!.id, note: "It was a booking site." })).rejects.toThrow("503");
    expect(card((await reportCards())[0]!).done).toBeUndefined();

    s.answer = 202;
    const sent = (await phone.call("bugReport.send", { messageId: m!.id, note: "It was a booking site." })).message;
    const ref = card(sent).bugReport?.reference ?? "";
    expect(card(sent).done).toBe(true);
    expect(ref).toMatch(/^R-[0-9A-F]{8}$/);
    const [span] = reports();
    expect(attr(span!, "langfuse.trace.tags")).toEqual(["bug-report"]);
    expect(attr(span!, "langfuse.trace.metadata.problem")).toBe("browser-stuck");
    expect(attr(span!, "langfuse.trace.metadata.reference")).toBe(ref);
    // Sent once, as the root observation's input: Langfuse v4 has no trace-level input.
    expect(attr(span!, "langfuse.trace.input")).toBeUndefined();
    const input = JSON.parse(attr(span!, "langfuse.observation.input") as string) as {
      summary: string;
      note: string;
      messages: Array<{ author: string; text: string }>;
      log: string[];
    };
    expect(input.note).toBe("It was a booking site.");
    expect(input.summary).toContain("never loaded");
    expect(input.summary).not.toContain("SECRETSECRET");
    expect(input.messages.some((x) => x.author === "user" && x.text.includes("my browser task hung"))).toBe(true);
    expect(input.messages.length).toBeLessThanOrEqual(20);
    const line = input.log.find((l) => l.includes("timed out"))!;
    expect(line).toContain("[EMAIL]");
    expect(line).not.toContain("lee@example.com");
    expect(line).not.toContain("abc123");
    expect(input.messages).toEqual(shown.messages);
    // Sent once: pressing Send again is refused, and so is its preview.
    await expect(phone.call("bugReport.send", { messageId: m!.id })).rejects.toThrow("already done");
    await expect(phone.call("bugReport.preview", { messageId: m!.id })).rejects.toThrow("already done");
    // The ask is used up: another yes doesn't open another card.
    expect((await call({ action: "open", problem: "browser-stuck", summary: "again" }, "yes")).text).toContain("no bug report offer");
  }, 60_000);

  test("Not now closes it and nothing is sent; that problem gets no card for a day, whoever asks", async () => {
    s.now += ANY_PROBLEM_MS;
    const opened = await call(
      { action: "open", problem: "feed-empty", summary: "The Feed stayed empty.", userAsked: true },
      "send a bug report",
    );
    expect(opened.isError).toBe(false);
    const m = (await reportCards()).at(-1)!;
    const before = (await phone.call("messages.list", { chatId: t.mainChatId })).messages.length;
    const { message } = await phone.call("cards.decline", { messageId: m.id });
    expect(card(message)).toMatchObject({ done: true, declined: true });
    await t.app.services.turns.idle(t.mainChatId);
    // Dropped quietly: no reply from the assistant, nothing sent.
    expect((await phone.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
    expect(reports()).toHaveLength(0);
    // The agent (or a page talking to it) can't reopen it on the user's supposed word, even after the hour.
    s.now += 2 * ANY_PROBLEM_MS;
    const again = await call({ action: "open", problem: "Feed empty", summary: "x", userAsked: true }, "send it");
    expect(again.text).toContain("said not now");
  }, 60_000);

  test("ignored: the user moves on and the card closes as skipped, with nothing said to the agent", async () => {
    s.now += SAME_PROBLEM_MS;
    await call({ action: "open", problem: "ignored", summary: "x", userAsked: true }, "send a bug report");
    const m = (await reportCards()).at(-1)!;
    let told = "";
    t.fake.enqueue((req) => ((told = JSON.stringify(req.body)), { text: "Here's the weather." }));
    await t.ask(t.mainChatId, "what's the weather?");
    expect(card((await reportCards()).find((x) => x.id === m.id)!)).toMatchObject({ done: true, skipped: true });
    expect(told).not.toContain("moved on without");
    expect(reports()).toHaveLength(0);
  }, 60_000);

  test("cards opened on the user's request: at most one an hour", async () => {
    s.now += SAME_PROBLEM_MS;
    const first = await call({ action: "open", problem: "first", summary: "x", userAsked: true }, "send a bug report");
    expect(first.isError).toBe(false);
    await phone.call("cards.decline", { messageId: (await reportCards()).at(-1)!.id });
    s.now += 10 * 60_000;
    const second = await call({ action: "open", problem: "second", summary: "x", userAsked: true }, "send a bug report");
    expect(second.text).toContain("less than an hour ago");
  }, 60_000);
});
