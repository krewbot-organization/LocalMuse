// An item that was already urgent and is due today: the check-in says so once that day, with an alert.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closingMessage } from "../../src/checkin/check-in.ts";
import type { TrackInput } from "../../src/tracking/tracking.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
let now = 0;
let t: TestServer;
let alerts: string[] = [];
beforeEach(async () => {
  now = localToInstant("2026-11-09T12:00", tz);
  alerts = [];
  t = await startTestServer({ clock: () => now });
}, 30_000);
afterEach(async () => {
  await t?.stop();
}, 30_000);

const at = (local: string) => {
  now = localToInstant(local, tz);
};
const tick = (local: string) => {
  at(local);
  return t.app.services.checkIn.tick();
};
const add = (input: Partial<TrackInput> = {}) =>
  t.app.services.tracking.track(t.mainChatId, {
    title: "Book the spring camp",
    status: "The lower price ends tomorrow",
    urgent: true,
    dueDate: "2026-11-10",
    ...input,
  }).item;
const said = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.filter((m) => m.author === "agent").map(textOf);
const listen = () => t.app.services.events.subscribe((e) => void (e.type === "alert" && alerts.push((e as { body: string }).body)));

describe("urgent since an earlier day, due today", () => {
  test("said once, with an alert; the day's next check-in is quiet", async () => {
    add();
    listen();
    t.fake.enqueue({ text: "The lower price for the spring camp ends today: book it now." });
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, urgent: 0, posted: true });
    expect(await said()).toEqual(["The lower price for the spring camp ends today: book it now."]);
    expect(alerts).toEqual(["The lower price for the spring camp ends today: book it now."]);
    expect(await tick("2026-11-10T09:05")).toEqual({ ran: false, reason: "no_changes" });
    expect(await said()).toHaveLength(1);
  }, 60_000);

  test("a date the model itself moves to today isn't said again", async () => {
    const item = add({ dueDate: "2026-11-09" });
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__update_tracking", input: { id: item.id, dueDate: "2026-11-10" } }] },
      { text: "Urgent: book the spring camp today." },
    );
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    expect(t.app.services.tracking.get(item.id).dueDate).toBe("2026-11-10");
    expect(await said()).toEqual([]);
    // Nor by a later check-in, which finds that date already there.
    expect(await tick("2026-11-10T09:05")).toEqual({ ran: false, reason: "no_changes" });
  }, 60_000);

  test("closed in this check-in, snoozed, not urgent or due another day: nothing", async () => {
    const closed = add();
    const snoozed = add({ title: "Sign the lease" });
    t.app.services.tracking.snooze(snoozed.id, localToInstant("2026-11-11T09:00", tz));
    add({ title: "Water the plants", urgent: false });
    add({ title: "Renew the passport", dueDate: "2026-11-12" });
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__update_tracking", input: { id: closed.id, state: "done" } }] },
      { text: "The spring camp is booked." },
    );
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    expect(t.app.services.tracking.get(closed.id).state).toBe("done");
    expect(await said()).toEqual([]);
  }, 60_000);

  test("snoozed until this morning: said once the snooze is over", async () => {
    const item = add();
    t.app.services.tracking.snooze(item.id, localToInstant("2026-11-10T08:00", tz));
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2026-11-10T09:05")).toMatchObject({ ok: true, posted: true });
    expect(await said()).toEqual(["Due today: Book the spring camp"]);
  }, 60_000);

  test("moved to a later day in this check-in: nothing", async () => {
    const item = add();
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__update_tracking", input: { id: item.id, dueDate: "2026-11-17" } }] },
      { text: "The spring camp's lower price was extended by a week." },
    );
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    expect(t.app.services.tracking.get(item.id).dueDate).toBe("2026-11-17");
    expect(await said()).toEqual([]);
  }, 60_000);

  test("it became urgent this morning, before the check-in: that alert was enough", async () => {
    at("2026-11-10T06:50");
    listen();
    add();
    t.fake.enqueue({ text: "The spring camp's lower price ends today." });
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    expect(alerts).toEqual(["The lower price ends tomorrow"]);
  }, 60_000);

  test("an item from another chat is said there, not in the main chat", async () => {
    const other = (await t.host.call("chats.create", {})).chat.id;
    t.app.services.tracking.track(other, { title: "Book the spring camp", status: "Open", urgent: true, dueDate: "2026-11-10" });
    t.fake.enqueue({ text: "The spring camp's lower price ends today." });
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: true, posted: false });
    expect(await said()).toEqual([]);
    expect((await t.host.call("messages.list", { chatId: other })).messages.map(textOf)).toEqual(["Due today: Book the spring camp"]);
  }, 60_000);

  test("the morning check-in failed: the next one says it, even with nothing new", async () => {
    add();
    const run = t.app.services.turns.runHidden;
    t.app.services.turns.runHidden = async () => ({ ok: false, text: "", error: "down", toolCalls: [] });
    expect(await tick("2026-11-10T07:05")).toMatchObject({ ok: false, posted: false });
    t.app.services.turns.runHidden = run;
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2026-11-10T09:05")).toMatchObject({ ok: true, morning: false, posted: true });
    expect(await said()).toEqual(["Due today: Book the spring camp"]);
  }, 60_000);
});

test("the message: the model's words where they speak of the item, a line of its own where they don't", () => {
  const camp = { title: "Book the spring camp" };
  const lease = { title: "Sign the lease" };
  expect(closingMessage("Nothing urgent.", false, [])).toEqual({ text: "" });
  expect(closingMessage("The bill is due.", true, [])).toEqual({ text: "The bill is due." });
  expect(closingMessage("Nothing urgent. The spring camp is still open.", false, [camp]).text).toBe("Due today: Book the spring camp");
  expect(closingMessage("", false, [camp]).text).toBe("Due today: Book the spring camp");
  expect(closingMessage("Your calendar is routine.", false, [camp]).text).toBe("Due today: Book the spring camp");
  expect(closingMessage("The spring camp's price ends today.", false, [camp, lease]).text).toBe(
    "The spring camp's price ends today.\n\nDue today: Sign the lease",
  );
  const long = { title: "Decide on the spring break camp for Robin" };
  const text = "One thing needs you: the early price for Robin's April camp ends today.";
  expect(closingMessage(text, false, [long]).text).toBe(text);
  expect(closingMessage("There's nothing urgent; the spring camp is open.", false, [camp]).text).toBe("Due today: Book the spring camp");
  // Alike: a text about one of them doesn't cover the other.
  const [phone, water] = [{ title: "Pay the phone bill" }, { title: "Pay the water bill" }];
  expect(closingMessage("Pay the water bill today.", false, [phone, water]).text).toBe(
    "Pay the water bill today.\n\nDue today: Pay the phone bill",
  );
  expect(closingMessage("Reply to Mark today.", false, [{ title: "Reply to Anna" }]).text).toBe("Due today: Reply to Anna");
  // Something new is urgent too: that had its alert from the To-do list, the due one gets its own.
  expect(closingMessage("Pay the bill now.", true, [camp])).toEqual({
    text: "Pay the bill now.\n\nDue today: Book the spring camp",
    alert: "Due today: Book the spring camp",
  });
});
