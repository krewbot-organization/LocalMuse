// Bug reports (design §21, decisions of 2026-11-17): the agent asks the server whether it may offer one (one per
// problem a day, none within an hour), opens the card only after the user's yes (or their own request), and Send
// uploads a report of its own, masked and signed, even with conversation sharing off. Not now, a failed upload and
// the switch in Settings, end to end with a scripted model.
// This file: when the agent may ask, and the switch. The others: bug-reports-card, bug-reports-long-chat.
import { describe, expect, test } from "bun:test";
import { forbiddenChanges } from "../../src/security/critical.ts";
import { ANY_PROBLEM_MS, SAME_PROBLEM_MS } from "../../src/telemetry/bug-reports.ts";
import { call, phone, s, uploads, useBugReportServer } from "../support/bug-reports-fixture.ts";

useBugReportServer();

describe("asking is rare", () => {
  test("once per problem a day, none within an hour; open only after asking", async () => {
    // Opening without asking first is refused.
    const early = await call({ action: "open", problem: "Chrome connect failed", summary: "x" });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("no bug report offer in this chat");

    const first = await call({ action: "may_ask", problem: "Chrome connect failed" });
    expect(first.text).toContain("You may ask once");
    // The same problem, however it's written, and anything else within the hour: no.
    expect((await call({ action: "may_ask", problem: "chrome-connect-FAILED!" })).text).toContain("already offered");
    s.now += 10 * 60_000;
    expect((await call({ action: "may_ask", problem: "spaces-save-truncated" })).text).toContain("less than an hour ago");
    // After the hour another problem may be asked about; the first still not, until a day has passed.
    s.now += ANY_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "spaces-save-truncated" })).text).toContain("You may ask once");
    s.now += ANY_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "chrome-connect-failed" })).text).toContain("already offered");
    s.now += SAME_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "chrome-connect-failed" })).text).toContain("You may ask once");
    expect(uploads.flat()).toHaveLength(0);
  }, 60_000);

  test("a refused ask ends the earlier one: the old yes no longer opens a card", async () => {
    s.now += SAME_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "mail-sync" })).text).toContain('problem "mail-sync"');
    // The user said no; later the agent tries again for it and is refused; then opening is refused too.
    s.now += 2 * ANY_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "mail-sync" })).text).toContain("already offered");
    expect((await call({ action: "open", problem: "mail-sync", summary: "x" }, "yes")).text).toContain("no bug report offer");
  }, 60_000);
});

describe("the switch", () => {
  test("off: the agent may not offer, but a report the user asks for still opens; the assistant can't turn it back on", async () => {
    const info = await phone.call("settings.setBugReports", { enabled: false });
    expect(info.info.bugReports).toBe(false);
    s.now += SAME_PROBLEM_MS;
    expect((await call({ action: "may_ask", problem: "new-thing" })).text).toContain("turned bug report offers off");
    const asked = await call({ action: "open", problem: "new-thing", summary: "It broke.", userAsked: true }, "please send a bug report");
    expect(asked.isError).toBe(false);
    expect(forbiddenChanges({ telemetry: { bugReports: false } }, { telemetry: {} })).toEqual(["bug report offers turned back on"]);
    expect(forbiddenChanges({ telemetry: {} }, { telemetry: { bugReports: false } })).toEqual([]);
    await phone.call("settings.setBugReports", { enabled: true });
  }, 60_000);
});
