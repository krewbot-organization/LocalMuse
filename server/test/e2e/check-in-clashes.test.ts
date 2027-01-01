// News that may clash with a plan in the next 48 hours comes as one message, not only a To-do entry (checkin/clashes.ts,
// proactive/questions.ts). Real server and engine; the mailbox, the calendar and the model's words are scripted.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
const iso = (local: string) => new Date(at(local)).toISOString();
let now = at("2026-11-09T06:30");
let t: TestServer;
let box: FakeMailbox;
const s = () => t.app.services;

beforeEach(async () => {
  now = at("2026-11-09T06:30");
  t = await startTestServer({ clock: () => now });
  box = new FakeMailbox("me@example.com");
  connectFakeMailbox(t, box);
  await s().settings.file.update((d) => void (d.alpha = { proactive: true }));
  // A first check-in sets the cursors: what comes after it is new.
  t.fake.enqueue({ text: "Nothing urgent." });
  await tick("2026-11-09T07:05");
  t.fake.reset();
}, 30_000);
afterEach(async () => {
  await t?.stop();
}, 30_000);

const tick = (local: string) => {
  now = at(local);
  return s().checkIn.tick();
};
const mail = (id: string, threadId: string, from: string, body: string) =>
  box.deliver({ id, threadId, from, to: "me@example.com", subject: "Tomorrow", date: "Mon, 9 Nov 2026 08:10 -0500", body });
/** Dinner with Ana, invited by address, on `day`. */
const dinner = (day = "2026-11-10") =>
  box.addEvent({
    id: "dinner",
    summary: "Dinner at the harbour",
    start: iso(`${day}T19:00`),
    end: iso(`${day}T21:00`),
    attendees: [{ email: "me@example.com", self: true }, { email: "ana@friends.example" }],
  });
/** The check-in writes a To-do about it, as a model would: both named, the next step as a question. */
const writesTodo = (extra: Record<string, unknown> = {}) =>
  t.fake.enqueue(
    {
      tools: [
        {
          name: "mcp__krewbot__track",
          input: {
            title: "Ana's train gets in at 8 on Tuesday; dinner is at 7",
            status: "She wrote that her train is late. Ask the restaurant to move it to 8:30?",
            sourceRef: "gmail:late",
            ...extra,
          },
        },
      ],
    },
    { text: "Noted the clash." },
  );
const noLook = () =>
  s()
    .db.query("INSERT OR REPLACE INTO kv (key, value) VALUES ('look.lastSlot', ?)")
    .run(String(now + 86_400_000));
const asked = async () => {
  const before = s().unasked.latest(50).length;
  noLook();
  await s().look.tick();
  return s().unasked.latest(50).length > before ? s().unasked.latest(1)[0]!.text : undefined;
};

test("a clash with tomorrow's dinner comes as one message with the question; a yes means preparing that step", async () => {
  dinner();
  mail("m1", "late", "Ana Lima <ana@friends.example>", "My train gets in at 8, sorry!");
  writesTodo();
  expect(await tick("2026-11-09T09:05")).toMatchObject({ ran: true, ok: true });
  expect(s().checkIn.clashes()).toHaveLength(1);

  now = at("2026-11-09T10:00");
  const text = await asked();
  expect(text).toMatch(
    /^“Dinner at the harbour” \(Tue, Nov 10, 7:00 PM\): Ana's train gets in at 8 on Tuesday; dinner is at 7\. Ask the restaurant to move it to 8:30\?$/,
  );
  const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
  expect(textOf(messages.at(-1)!)).toBe(text!);
  // Once.
  now = at("2026-11-09T14:00");
  expect(await asked()).toBeUndefined();

  // The answer: the chat's agent is told what the yes is for, and that nothing changes before the step is agreed.
  let seen = "";
  t.fake.enqueue((req) => ((seen = JSON.stringify(req.body)), { text: "Here's a draft to the restaurant." }));
  await t.ask(t.mainChatId, "yes");
  const todo = s()
    .tracking.openItems()
    .find((i) => i.sourceRef === "gmail:late")!;
  expect(seen).toContain(`A yes answers the question about To-do ${todo.id}`);
  expect(seen).toContain("Ask the restaurant to move it to 8:30?");
  expect(seen).toContain("don't change the plan or the To-do before they agree to it");
}, 60_000);

test("not for a plan days away, an urgent To-do, or a plan found by name alone", async () => {
  // Three days away: a To-do entry only.
  dinner("2026-11-13");
  mail("m1", "late", "Ana Lima <ana@friends.example>", "My train gets in at 8, sorry!");
  writesTodo();
  await tick("2026-11-09T09:05");
  expect(s().checkIn.clashes()).toEqual([]);

  // Urgent: it alerts by itself.
  box.addEvent({
    id: "lunch",
    summary: "Lunch at the market",
    start: iso("2026-11-10T12:30"),
    end: iso("2026-11-10T13:30"),
    attendees: [{ email: "me@example.com", self: true }, { email: "bo@friends.example" }],
  });
  mail("m2", "bo", "Bo Park <bo@friends.example>", "Can't make lunch, sorry.");
  writesTodo({ title: "Bo can't make lunch tomorrow", sourceRef: "gmail:bo", urgent: true });
  await tick("2026-11-09T11:05");
  expect(s().checkIn.clashes()).toEqual([]);

  // Only by a name: someone else may have that name.
  box.addEvent({
    id: "cinema",
    summary: "Cinema with Cleo",
    start: iso("2026-11-10T20:00"),
    end: iso("2026-11-10T22:00"),
    attendees: [{ email: "me@example.com", self: true }],
  });
  mail("m3", "cleo", "Cleo <cleo@elsewhere.example>", "Running late tomorrow.");
  writesTodo({ title: "Cleo is running late tomorrow", sourceRef: "gmail:cleo" });
  await tick("2026-11-09T13:05");
  expect(s().checkIn.clashes()).toEqual([]);
}, 60_000);

test("checked again right before it's sent: a moved dinner or a changed To-do isn't asked about", async () => {
  dinner();
  mail("m1", "late", "Ana Lima <ana@friends.example>", "My train gets in at 8, sorry!");
  writesTodo();
  await tick("2026-11-09T09:05");
  expect(s().checkIn.clashes()).toHaveLength(1);
  // The dinner moved to 8:30 meanwhile: the calendar is read again, and it isn't asked.
  box.touchEvent({
    id: "dinner",
    summary: "Dinner at the harbour",
    start: iso("2026-11-10T20:30"),
    end: iso("2026-11-10T22:00"),
    attendees: [{ email: "me@example.com", self: true }, { email: "ana@friends.example" }],
  });
  now = at("2026-11-09T10:00");
  expect(await asked()).toBeUndefined();

  // Another one whose To-do the person closed: not asked either.
  box.addEvent({
    id: "walk",
    summary: "Walk in the park",
    start: iso("2026-11-10T10:00"),
    end: iso("2026-11-10T11:00"),
    attendees: [{ email: "me@example.com", self: true }, { email: "dee@friends.example" }],
  });
  mail("m2", "dee", "Dee Ray <dee@friends.example>", "Rain tomorrow, maybe later?");
  writesTodo({ title: "Dee asks to walk later because of rain", sourceRef: "gmail:dee" });
  await tick("2026-11-09T11:05");
  const dee = s()
    .tracking.openItems()
    .find((i) => i.sourceRef === "gmail:dee")!;
  s().tracking.update(dee.id, { state: "done" });
  now = at("2026-11-09T14:10");
  expect(await asked()).toBeUndefined();
}, 60_000);
