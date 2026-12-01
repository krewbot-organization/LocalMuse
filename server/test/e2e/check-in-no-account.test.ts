// The check-in with no mail or calendar account: the morning pass still reviews Tracking; the other
// slots have nothing to read and skip without a model call.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { REAL_TOKEN, startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-09T06:00");

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now, configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tick = (local: string) => {
  now = at(local);
  return t.app.services.checkIn.tick();
};

test("no model yet: the check-in waits, and the morning pass runs once one is set up", async () => {
  expect(await tick("2026-11-09T07:01")).toEqual({ ran: false, reason: "no_model" });
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
});

test("no account: the morning pass reviews Tracking; later slots skip", async () => {
  t.fake.enqueue(
    { tools: [{ name: "mcp__krewbot__track", input: { title: "Pay rent", status: "Due today", dueDate: "2026-11-09" } }] },
    { text: "ok" },
  );
  await t.ask(t.mainChatId, "remind me to pay rent today");
  t.fake.reset();

  t.fake.enqueue((req) => {
    expect(req.lastUser).toContain("No mail or calendar account is connected.");
    expect(req.lastUser).toContain("Pay rent — Due today (due 2026-11-09)");
    expect(req.lastUser).toContain("This is the morning pass: look over the open To-do items");
    expect(req.lastUser).not.toContain("today's calendar");
    return { text: "Nothing urgent." };
  });
  expect(await tick("2026-11-09T07:05")).toEqual({ ran: true, morning: true, ok: true, urgent: 0, posted: false });

  expect(await tick("2026-11-09T09:05")).toEqual({ ran: false, reason: "no_changes" });
  expect(t.fake.mainRequests.length).toBe(1);
}, 60_000);

test("apps: only those on for check-ins, reads only, in the morning pass; nothing queues an approval", async () => {
  const { startFakeConnector } = await import("../support/fake-connector.ts");
  const tracker = startFakeConnector({ auth: false });
  try {
    await t.host.call("connectors.add", { url: tracker.url, name: "Tracker" });
    const morning = async (day: string, check: (results: string[], prompt: string) => void) => {
      t.fake.reset();
      t.fake.enqueue(
        {
          tools: [
            { name: "mcp__krewbot__tracker__list_issues", input: {} },
            { name: "mcp__krewbot__tracker__create_issue", input: { title: "x" } },
          ],
        },
        (req) => {
          check(
            req.toolResults.map((r) => r.text),
            t.fake.mainRequests[0]!.lastUser,
          );
          return { text: "Nothing urgent." };
        },
      );
      expect(await tick(`${day}T07:05`)).toMatchObject({ ran: true, morning: true, ok: true });
    };
    // An untested app is off for check-ins until settings.json turns it on.
    await morning("2026-11-10", ([read, write], prompt) => {
      expect(read).toContain("isn't on for check-ins");
      expect(write).toContain("isn't on for check-ins");
      expect(prompt).not.toContain("Apps you may read");
    });
    t.app.services.settings.file.update((d) => void (d.connectors = { ...d.connectors, feed: { tracker: true } }));
    await morning("2026-11-11", ([read, write], prompt) => {
      expect(read).toContain("ENG-1 Fix the gripper");
      expect(write).toContain("Background check-ins only read apps");
      expect(prompt).toContain("Apps you may read for the To-do list and the Feed");
      expect(prompt).toContain("Tracker");
    });
    expect(tracker.calls.map((c) => c.tool)).toEqual(["list_issues"]);
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toHaveLength(0);
  } finally {
    tracker.stop();
  }
}, 90_000);
