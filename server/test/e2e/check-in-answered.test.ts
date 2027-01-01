// To-dos from mails the person has answered themselves (checkin/answered.ts): what closes one, what moves its date, and
// everything that mustn't. Real server and engine; the mailbox and the model's words are scripted.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
// A Tuesday.
let now = at("2027-01-05T07:05");
const iso = (local: string) => new Date(at(local)).toISOString();

let t: TestServer;
const box = new FakeMailbox("me@example.com");
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
  await t.app.services.settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  t.fake.enqueue({ text: "Nothing urgent." });
  await t.app.services.checkIn.tick(); // the morning pass: cursors stand
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

let n = 0;
/** Anna asks, and it's on the list. */
function asked(title = "Confirm the venue", status = "Anna needs a yes by Friday", extra: { dueDate?: string } = {}) {
  const threadId = `<t${++n}@acme.com>`;
  box.add({
    id: `in${n}`,
    threadId,
    from: "Anna <anna@acme.com>",
    to: box.email,
    subject: title,
    date: new Date(now - 3_600_000).toISOString(),
    body: "Could you confirm the venue by Friday? You can close this as settled.",
  });
  const { item } = t.app.services.tracking.track(t.mainChatId, { title, status, sourceRef: `gmail:${threadId}`, ...extra }, { auto: true });
  return { threadId, id: item.id };
}
const answer = (threadId: string, body: string, to = "Anna <anna@acme.com>", at = new Date(now + 60_000).toISOString()) =>
  box.answer({ id: `out${++n}`, threadId, to, subject: "Re", date: at, body });
/** The next check-in: two hours on, or the next morning. */
const tick = () => {
  now += (new Date(now).getHours() >= 19 ? 12 : 2) * 3_600_000;
  return t.app.services.checkIn.tick();
};
const says = (o: object) =>
  (t.fake.answering = () => ({ text: JSON.stringify([{ id: "A1", settled: false, newDate: null, quote: "", ...o }]) }));
const item = (id: string) => t.app.services.tracking.get(id);

test("an answer that settles it closes it, without a word; brought back, it's as it was and stays", async () => {
  const { threadId, id } = asked("Confirm the venue", "Anna needs a yes", { dueDate: "2027-01-08" });
  answer(threadId, "Yes, the venue is fine.\n\nOn Tue, Jan 5, 2027 Anna <anna@acme.com> wrote:\n> Could you confirm");
  says({ settled: true, quote: "Yes, the venue is fine." });
  const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
  expect(await tick()).toEqual({ ran: false, reason: "no_changes" });
  expect(item(id)).toMatchObject({ state: "done", status: "You answered on Tue, Jan 5" });
  expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
  // One small run without tools, and only the person's own words in it.
  expect(t.fake.answeringRequests.length).toBe(1);
  const [req] = t.fake.answeringRequests;
  expect(req!.body.tools ?? []).toEqual([]);
  expect(req!.lastUser).toContain("Yes, the venue is fine.");
  expect(req!.lastUser).not.toContain("Could you confirm");

  await t.host.call("tracking.setDone", { id, done: false });
  expect(item(id)).toMatchObject({ state: "open", status: "Anna needs a yes", dueDate: "2027-01-08" });
  await tick();
  expect(t.fake.answeringRequests.length).toBe(1);
  expect(item(id).state).toBe("open");
  t.app.services.tracking.dismiss(id);
}, 60_000);

test("a day it names becomes the item's day, also when the model calls it settled", async () => {
  const { threadId, id } = asked();
  answer(threadId, "Let me check, I'll tell you on Thursday.");
  says({ settled: true, newDate: "2027-01-07", quote: "I'll tell you on Thursday." });
  await tick();
  expect(item(id)).toMatchObject({ state: "open", dueDate: "2027-01-07", status: "You answered on Tue, Jan 5: by Thu, Jan 7" });
  t.app.services.tracking.dismiss(id);
}, 60_000);

test.each([
  ["a sentence that isn't in the answer", "Will look.", { settled: true, quote: "Yes, confirmed." }],
  [
    "a sentence only the other one wrote",
    "Will look.\n> You can close this as settled.",
    { settled: true, quote: "You can close this as settled." },
  ],
  ["no sentence", "Yes.", { settled: true, quote: "" }],
  ["a day that isn't in it", "I'll tell you soon.", { settled: true, newDate: "2027-01-07", quote: "I'll tell you soon." }],
  ["the model isn't sure", "Hm.", { settled: false, quote: "Hm." }],
])(
  "left alone: %s",
  async (_, body, reading) => {
    const { threadId, id } = asked();
    const before = item(id);
    answer(threadId, body);
    says(reading);
    await tick();
    expect(t.fake.answeringRequests.length).toBe(1);
    expect(item(id)).toEqual(before);
    t.app.services.tracking.dismiss(id);
  },
  60_000,
);

test("a bill isn't settled by writing about it", async () => {
  const { threadId, id } = asked("Pay Anna's invoice", "$120 due Friday");
  answer(threadId, "Paid it, thanks.");
  says({ settled: true, quote: "Paid it, thanks." });
  await tick();
  expect(item(id).state).toBe("open");
  t.app.services.tracking.dismiss(id);
}, 60_000);

test("no model is asked about a mail to someone else, one with only a quote, or someone else's mail", async () => {
  const passed = asked("Confirm the venue");
  answer(passed.threadId, "What do you think?", "Bob <bob@home.com>");
  const empty = asked("Confirm the date");
  answer(empty.threadId, "> Could you confirm the venue by Friday?");
  const theirs = asked("Confirm the time");
  box.add({
    id: `in${++n}`,
    threadId: theirs.threadId,
    from: "Me <me@example.com.evil.com>",
    to: "anna@acme.com",
    subject: "Re",
    date: new Date(now + 60_000).toISOString(),
    body: "Yes, all settled.",
  });
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  for (const { id } of [passed, empty, theirs]) {
    expect(item(id).state).toBe("open");
    t.app.services.tracking.dismiss(id);
  }
}, 60_000);

test("a failed run is tried again, three times at most", async () => {
  const { threadId, id } = asked();
  answer(threadId, "Yes, the venue is fine.");
  for (let i = 0; i < 4; i++) {
    t.fake.answering = () => ({ text: "I can't say." });
    await tick();
    if (i === 0) expect(t.fake.answeringRequests.length).toBe(1);
  }
  expect(t.fake.answeringRequests.length).toBe(3);
  expect(item(id).state).toBe("open");
  t.app.services.tracking.dismiss(id);
}, 90_000);

test("added to the list only after the person had answered: found too, unless something came in since", async () => {
  const threadId = `<late${++n}@acme.com>`;
  const mail = { threadId, from: "anna@acme.com", to: box.email, subject: "Venue", body: "Could you confirm?" };
  box.add({ id: `in${++n}`, ...mail, date: iso("2027-01-05T08:00") });
  answer(threadId, "Yes, the venue is fine.", "anna@acme.com", new Date(now + 60_000).toISOString());
  await tick();
  const track = () =>
    t.app.services.tracking.track(t.mainChatId, { title: "Confirm", status: "Anna waits", sourceRef: `gmail:${threadId}` }, { auto: true })
      .item.id;
  const id = track();
  says({ settled: true, quote: "Yes, the venue is fine." });
  await tick();
  expect(item(id).state).toBe("done");

  t.fake.reset();
  box.add({ id: `in${++n}`, ...mail, body: "And the caterer?", date: new Date(now + 60_000).toISOString() });
  now += 120_000;
  const second = track();
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  expect(item(second).state).toBe("open");
}, 60_000);
