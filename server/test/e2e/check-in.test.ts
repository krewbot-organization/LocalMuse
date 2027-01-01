// The background check-in end to end (design §11): a hidden session on the fast model that looks at
// what's new in mail and calendar and keeps Tracking current. Real server and Claude engine; the mail
// account (fake-mailbox.ts) and the model are scripted fakes; the test moves the clock.
import { withOffset } from "../../src/schedules/recurrence.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { CHECK_IN_TOOLS } from "../../src/checkin/check-in.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-09T06:30");

let t: TestServer;
const box = new FakeMailbox("me@example.com");
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tick = (local: string) => {
  now = at(local);
  return t.app.services.checkIn.tick();
};
const mainMessages = async () => (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;

describe("background check-in", () => {
  test("nothing runs before the window opens", async () => {
    expect(await tick("2026-11-09T06:30")).toEqual({ ran: false, reason: "not_due" });
    expect(t.fake.mainRequests.length).toBe(0);
  });

  test("the morning pass runs even with nothing new, hidden, on the fast model", async () => {
    const before = (await mainMessages()).length;
    const info = t.host.waitFor((e) => e.type === "server.updated" && e.info.checkIn.lastRunAt === at("2026-11-09T07:05"), 10_000);
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2026-11-09T07:05")).toEqual({ ran: true, morning: true, ok: true, urgent: 0, posted: false });

    const [req] = t.fake.mainRequests;
    expect(req!.body.model).toBe("claude-haiku-5-5");
    expect(req!.lastUser).toContain("This is the morning pass");
    expect(req!.lastUser).toContain("The To-do list is empty.");
    // First run: no cursors yet, so it can't tell what's new and says how to look.
    expect(req!.lastUser).toContain("search for `newer_than:1d` (IMAP searches by day)");
    // Nothing urgent: the chat stays untouched.
    expect((await mainMessages()).length).toBe(before);
    await info;

    // The slot ran; the next minute doesn't run it again.
    expect(await tick("2026-11-09T07:30")).toEqual({ ran: false, reason: "not_due" });
  }, 60_000);

  test("cheap skip: no new mail and no calendar change means no model call", async () => {
    expect(await tick("2026-11-09T09:05")).toEqual({ ran: false, reason: "no_changes" });
    expect(t.fake.mainRequests.length).toBe(0);
  });

  test("reading or sending mail doesn't count as new; new inbox mail does", async () => {
    // Mail the user sends from KrewBot isn't inbox mail.
    await box.provider.send({ to: ["anna@acme.com"], subject: "hi", body: "hello" });
    expect(await tick("2026-11-09T11:00")).toEqual({ ran: false, reason: "no_changes" });

    box.deliver({
      id: "m1",
      threadId: "t1",
      from: "Anna <anna@acme.com>",
      to: "me@example.com",
      subject: "PO needs your signature today",
      date: "Mon, 9 Nov 2026 12:40 -0500",
      body: "Hi, the gripper PO must be signed by 5pm or we lose the slot.",
    });
    const alert = t.host.waitFor((e) => e.type === "alert" && e.title === "Sign the Acme PO", 30_000);
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain("New in the inbox (1)");
        expect(req.lastUser).toContain(
          `thread t1: ${withOffset("2026-11-09T17:40:00.000Z", tz)} from Anna <anna@acme.com> “PO needs your signature today”`,
        );
        expect(req.lastUser).not.toContain("morning pass");
        return {
          tools: [
            {
              name: "mcp__krewbot__track",
              input: {
                title: "Sign the Acme PO",
                status: "Anna needs it signed by 5pm today",
                urgent: true,
                dueDate: "2026-11-09",
                sourceRef: "gmail:t1",
              },
            },
          ],
        };
      },
      { text: "Anna needs the gripper PO signed by 5pm today; I added it to Tracking." },
    );
    expect(await tick("2026-11-09T13:05")).toEqual({ ran: true, morning: false, ok: true, urgent: 1, posted: true });

    // Urgent: an alert and a message in the main chat, written by the agent; the session itself stays hidden.
    const a = (await alert) as Extract<EventEnvelope, { type: "alert" }>;
    expect(a.chatId).toBe(t.mainChatId);
    const last = (await mainMessages()).at(-1)!;
    expect(last.author).toBe("agent");
    expect(textOf(last)).toBe("Sign the Acme PO. Anna needs it signed by 5pm today");
    expect(last.parts.some((p) => p.type === "tool")).toBe(false);
    const { items } = await t.host.call("tracking.list", {});
    expect(items).toMatchObject([{ title: "Sign the Acme PO", urgent: true, sourceRef: "gmail:t1", chatId: t.mainChatId }]);

    // The cursor moved: the same mail isn't new next time.
    expect(await tick("2026-11-09T15:05")).toEqual({ ran: false, reason: "no_changes" });
  }, 60_000);

  test("calendar changes run it; it can't run commands; non-urgent results stay out of the chat", async () => {
    box.touchEvent({ id: "board", summary: "Board meeting", start: "2026-11-10T09:00:00-05:00", end: "2026-11-10T10:00:00-05:00" });
    const before = (await mainMessages()).length;
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain("Calendar changes (1)");
        const at = (iso: string) => withOffset(iso, tz);
        expect(req.lastUser).toContain(
          `event board: “Board meeting” ${at("2026-11-10T14:00:00.000Z")} – ${at("2026-11-10T15:00:00.000Z")}`,
        );
        expect(req.lastUser).toContain("Open To-do items:");
        // MEMORY.md is in its system prompt, and its instructions say so rather than sending it to read the file.
        expect(JSON.stringify(req.body)).toContain("MEMORY.md, already in your instructions, has context about the user");
        return {
          tools: [
            { name: "Bash", input: { command: "echo hi > /tmp/x" } },
            { name: "Read", input: { file_path: "MEMORY.md" } },
          ],
        };
      },
      (req) => {
        const texts = req.toolResults.map((r) => r.text);
        expect(texts.every((x) => x.includes("Not available in the background check-in"))).toBe(true);
        // A bare file name isn't in the memory folder: the refusal says where its files are, and that MEMORY.md is already there.
        expect(texts[0]).toContain(`(${t.app.services.paths.memory}/…, by whole path). MEMORY.md is already in your instructions.`);
        return { text: "Nothing urgent." };
      },
    );
    expect(await tick("2026-11-09T17:05")).toEqual({ ran: true, morning: false, ok: true, urgent: 0, posted: false });
    expect((await mainMessages()).length).toBe(before);
  }, 60_000);

  test("expired history counts as changed; missed slots catch up once", async () => {
    box.expire.mail = true;
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain("Mail: couldn't tell exactly what's new");
      expect(req.lastUser).toContain("Calendar: no changes.");
      return { text: "Nothing urgent." };
    });
    // The Mac slept through 19:00; at 20:30 it's still that slot's interval, so it runs once.
    expect(await tick("2026-11-09T20:30")).toMatchObject({ ran: true, morning: false });
    expect(await tick("2026-11-09T20:45")).toEqual({ ran: false, reason: "not_due" });
    // After the window: nothing.
    expect(await tick("2026-11-09T23:30")).toEqual({ ran: false, reason: "not_due" });
  }, 60_000);

  test("the next day starts with a morning pass, even when it's late", async () => {
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2026-11-10T09:10")).toMatchObject({ ran: true, morning: true });
    // Urgent for the day it was due only.
    expect(t.fake.mainRequests[0]!.lastUser).toContain("Sign the Acme PO — Anna needs it signed by 5pm today (due 2026-11-09) [gmail:t1]");
  }, 60_000);

  test("it may only read and organize: sending, scheduling and web search are refused", async () => {
    box.touchEvent({ id: "offsite", summary: "Offsite", start: "2026-11-11T09:00:00-05:00", end: "2026-11-11T17:00:00-05:00" });
    t.fake.enqueue(
      {
        tools: [
          { name: "mcp__krewbot__create_schedule", input: { title: "x", prompt: "email text", at: "2026-11-10T09:00" } },
          { name: "WebSearch", input: { query: "email text" } },
          { name: "mcp__krewbot__mail_send", input: { to: ["a@b.c"], subject: "x", body: "y" } },
          { name: "mcp__krewbot__list_tracking", input: {} },
        ],
      },
      (req) => {
        // Tools the check-in isn't shown (only its own) are unknown to the engine, so they never reach the
        // server; the engine's own tools are refused by the check-in's rule. Results come back in any order.
        const texts = req.toolResults.map((r) => r.text);
        const result = (part: string) => texts.find((x) => x.includes(part)) ?? "";
        expect(result("create_schedule")).toContain("No such tool available");
        expect(result("mail_send")).toContain("No such tool available");
        expect(result("WebSearch") || result("Not available")).toContain("Not available in the background check-in");
        // list_tracking ran: one result that is neither an unknown tool nor a refusal.
        expect(texts.filter((x) => !x.includes("No such tool") && !x.includes("Not available")).length).toBe(1);
        return { text: "Nothing urgent." };
      },
    );
    expect(await tick("2026-11-10T11:05")).toMatchObject({ ran: true, ok: true });
    expect((await t.host.call("schedules.list", {})).schedules).toHaveLength(0);
    expect(t.fake.searches).toHaveLength(0);
  }, 60_000);

  test("every tool on the check-in's allow-list exists", () => {
    const names = new Set(t.app.services.mcp.toolNames());
    // find_tools and run_tool are offered only while some app keeps tools behind search (endpoint.ts revealTools).
    const offeredLater = new Set(["find_tools", "run_tool"]);
    for (const tool of CHECK_IN_TOOLS) expect(names.has(tool) || offeredLater.has(tool)).toBe(true);
  });

  test("settings: change the window or turn it off", async () => {
    await expect(t.host.call("settings.setCheckIn", { startHour: 22, endHour: 8 })).rejects.toThrow("start before it ends");
    const { info } = await t.host.call("settings.setCheckIn", { everyHours: 3, enabled: false });
    expect(info.checkIn).toMatchObject({ enabled: false, startHour: 7, endHour: 22, everyHours: 3 });
    expect(await tick("2026-11-10T13:05")).toEqual({ ran: false, reason: "disabled" });
    await t.host.call("settings.setCheckIn", { enabled: true });
  });
});
