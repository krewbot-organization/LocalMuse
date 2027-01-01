// Plans next to the news, the parts without a server (src/checkin/plan-links.ts): who a mail is from, and what a run
// is told to do with news that doesn't fit — offer the next step, or, for local models until a trial, only tell.
import { expect, test } from "bun:test";
import { newsForTask, sender } from "../../src/checkin/plan-links.ts";
import type { MailSummary } from "../../src/mail/types.ts";

test("the sender is the address the mail came from; a name that holds an address gives no name", () => {
  expect(sender("Ana Lima <ana@friends.example>")).toEqual({ address: "ana@friends.example", name: "Ana Lima" });
  expect(sender('"Lima, Ana" <ana@friends.example>')).toEqual({ address: "ana@friends.example", name: "" });
  expect(sender("Ana <ana@friends.example> <someone@elsewhere.example>")).toEqual({ address: "someone@elsewhere.example", name: "" });
  expect(sender("ana@friends.example")).toEqual({ address: "ana@friends.example", name: "" });
  expect(sender("ana@friends.example, bo@friends.example")).toEqual({ address: "", name: "" });
});

test("a task's news: the next step is offered as a question, or, where offering is off, only told", async () => {
  const now = Date.parse("2026-11-09T12:00:00Z");
  const mail: MailSummary = {
    id: "m1",
    threadId: "late",
    from: "Ana Lima <ana@friends.example>",
    to: "me@example.com",
    subject: "Friday",
    date: "Mon, 9 Nov 2026 10:00 +0000",
    snippet: "My train gets in at 8",
    unread: true,
  };
  const task = { id: "s1", title: "Friday dinner", prompt: "Check dinner with ana@friends.example" };
  const since = now - 86_400_000;
  const deps = (offer: boolean) => ({
    mailAccounts: () => [{ id: "a1", email: "me@example.com" }],
    searchMail: async () => [mail],
    followsOf: () => [],
    timeZone: () => "UTC",
    now: () => now,
    offer,
  });
  const offered = await newsForTask(deps(true), task, since);
  expect(offered).toContain("[gmail:late]");
  expect(offered).toContain("offer the next step as a question the user can answer yes to");
  const told = await newsForTask(deps(false), task, since);
  expect(told).toContain("[gmail:late]");
  expect(told).toContain("If it doesn't fit, say so; change nothing because of it");
  expect(told).not.toContain("offer");
});
