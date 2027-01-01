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
  // Promises read the same mails (promises.test.ts).
  await t.app.services.settings.file.update((d) => void (d.promises = { mail: false }));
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
    id: `INBOX:${n}`,
    threadId,
    from: "Anna <anna@acme.com>",
    to: box.email,
    subject: title,
    date: new Date(now - 3_600_000).toISOString(),
    body: "Hi Max,\nCould you confirm the venue by Friday (you can close this as settled)?\nThanks, Anna",
  });
  const { item } = t.app.services.tracking.track(t.mainChatId, { title, status, sourceRef: `gmail:${threadId}`, ...extra }, { auto: true });
  return { threadId, id: item.id };
}
const answer = (threadId: string, body: string, to = "Anna <anna@acme.com>", at = new Date(now + 60_000).toISOString()) =>
  box.answer({ id: `Sent:${++n}`, threadId, to, subject: "Re", date: at, body });
/** The next check-in: two hours on, or the next morning. */
const tick = () => {
  now += (new Date(now).getHours() >= 19 ? 12 : 2) * 3_600_000;
  return t.app.services.checkIn.tick();
};
const says = (o: object) =>
  (t.fake.answering = () => ({ text: JSON.stringify([{ id: "A1", settled: false, newDate: null, quote: "", ...o }]) }));
/** A model that takes every answer for a yes. */
const allSettled = () =>
  (t.fake.answering = ({ lastUser }) => ({
    text: JSON.stringify(
      lastUser
        .split("\n")
        .filter((l) => l.startsWith('{"id":"A'))
        .map((l) => JSON.parse(l))
        .map((a) => ({ id: a.id, settled: true, newDate: null, quote: a.answer.split("\n")[0] })),
    ),
  }));
const item = (id: string) => t.app.services.tracking.get(id);

test("an answer that settles it closes it, without a word; brought back, it's as it was and stays", async () => {
  const { threadId, id } = asked("Confirm the venue", "Anna needs a yes", { dueDate: "2027-01-08" });
  answer(threadId, "Yes, the venue is fine.\n\nOn Tue, Jan 5, 2027 Anna <anna@acme.com> wrote:\n> Could you confirm");
  says({ settled: true, quote: "Yes, the venue is fine." });
  const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
  expect(await tick()).toEqual({ ran: false, reason: "no_changes" });
  expect(item(id)).toMatchObject({ state: "done", status: "Anna needs a yes · You answered on Tue, Jan 5" });
  expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
  // One small run without tools: the person's own words, and what they were asked.
  expect(t.fake.answeringRequests.length).toBe(1);
  const [req] = t.fake.answeringRequests;
  expect(req!.body.tools ?? []).toEqual([]);
  expect(req!.lastUser).toContain("Yes, the venue is fine.");
  expect(req!.lastUser).toContain('"theyWrote":["Hi Max,\\nCould you confirm the venue');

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
  expect(item(id)).toMatchObject({
    state: "open",
    dueDate: "2027-01-07",
    status: "Anna needs a yes by Friday · You answered on Tue, Jan 5: by Thu, Jan 7",
  });
  t.app.services.tracking.dismiss(id);
}, 60_000);

test.each([
  ["a sentence that isn't in the answer", "Will look.", { settled: true, quote: "Yes, confirmed." }],
  [
    "a sentence only the other one wrote",
    "Will look.\n> Could you confirm the venue by Friday (you can close this as settled)?",
    { settled: true, quote: "you can close this as settled" },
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

test("a bill is never touched: no model is asked", async () => {
  const { threadId, id } = asked("Answer Anna about the catering", "Invoice $120 due Friday", { dueDate: "2027-01-08" });
  const before = item(id);
  answer(threadId, "I'll do it on January 20.");
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  expect(item(id)).toEqual(before);
  t.app.services.tracking.dismiss(id);
}, 60_000);

test("put off by the answer, it's no longer urgent, and a later answer closes it with its line kept", async () => {
  const { threadId, id } = asked("Confirm the venue", "Anna needs a yes");
  t.app.services.tracking.update(id, { urgent: true }, { owner: true });
  t.app.services.checkIn.tells(item(id));
  const day = (ms: number) => new Date(ms).toLocaleDateString("en-CA");
  const due = day(now + 12 * 86_400_000);
  answer(threadId, `I'll tell you on ${due}.`);
  says({ newDate: due, quote: `I'll tell you on ${due}.` });
  await tick();
  expect(item(id)).toMatchObject({ state: "open", urgent: false, dueDate: due });
  answer(threadId, "Yes, we take it.");
  says({ settled: true, quote: "Yes, we take it." });
  await tick();
  expect(item(id).state).toBe("done");
  expect(item(id).status).toMatch(/^Anna needs a yes · You answered on [^·:]+$/);
  // Brought back by the agent, too, it has its old line.
  expect(t.app.services.tracking.update(id, { state: "open" }, { owner: true }).status).toBe("Anna needs a yes");
  t.app.services.tracking.dismiss(id);
}, 60_000);

test("a thread the person had written in before is no different", async () => {
  const threadId = `<before${++n}@acme.com>`;
  const ago = (min: number) => new Date(now - min * 60_000).toISOString();
  const mail = { threadId, subject: "Venue" };
  box.add({ id: `INBOX:${++n}`, ...mail, from: "anna@acme.com", to: box.email, date: ago(60), body: "Could you confirm?" });
  answer(threadId, "Which one was it?", "anna@acme.com", ago(30));
  box.add({ id: `INBOX:${++n}`, ...mail, from: "anna@acme.com", to: box.email, date: ago(20), body: "The one in town." });
  const { item: todo } = t.app.services.tracking.track(
    t.mainChatId,
    { title: "Confirm the hall in town", status: "Anna waits", sourceRef: `gmail:${threadId}` },
    { auto: true },
  );
  answer(threadId, "Yes, the one in town is fine.", "anna@acme.com");
  says({ settled: true, quote: "Yes, the one in town is fine." });
  await tick();
  expect(item(todo.id).state).toBe("done");
}, 60_000);

test("what the person put on the list after they had answered isn't closed by that answer", async () => {
  const { threadId, id } = asked();
  t.app.services.tracking.dismiss(id);
  answer(threadId, "Yes, the venue is fine.", "anna@acme.com", new Date(now + 1000).toISOString());
  now += 3_600_000;
  const own = t.app.services.tracking.track(
    t.mainChatId,
    { title: "Ask Anna", status: "About parking", sourceRef: `gmail:${threadId}` },
    { owner: true },
  );
  now -= 3_600_000;
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  expect(own.item.state).toBe("open");
  t.app.services.tracking.dismiss(own.item.id);
}, 60_000);

test("no model is asked where it isn't certain who was answered, or when it's about an amount", async () => {
  const bob = (threadId: string, at: number) =>
    box.add({
      id: `INBOX:${++n}`,
      threadId,
      from: "Bob <bob@home.com>",
      to: box.email,
      subject: "Lunch",
      date: new Date(at).toISOString(),
      body: "Lunch?",
    });
  // To Bob, with Anna only in cc.
  const all = asked("Confirm the venue");
  bob(all.threadId, now + 1000);
  answer(all.threadId, "Yes, that works for me.", "Bob <bob@home.com>");
  box.mail.at(-1)!.cc = "anna@acme.com";
  // Bob wrote last before the item was made, and the answer is his.
  const first = asked("Confirm the hall");
  bob(first.threadId, now - 1000);
  answer(first.threadId, "Yes, that works for me.", "Bob <bob@home.com>");
  const cc = asked("Confirm the room");
  answer(cc.threadId, "Yes, that works for me.", "Carla <carla@home.com>");
  box.mail.at(-1)!.cc = "anna@acme.com";
  // To Anna, but the item may be Bob's.
  const two = asked("Confirm the table");
  bob(two.threadId, now - 1000);
  answer(two.threadId, "Yes, that works for me.");
  // Two in a row: the second doesn't say what the first did.
  const twice = asked("Confirm the garden");
  answer(twice.threadId, "Not the date yet, I must ask my boss.", "anna@acme.com", new Date(now + 1000).toISOString());
  answer(twice.threadId, "And yes, the garden is fine.", "anna@acme.com", new Date(now + 2000).toISOString());
  // Anna asks something else before the answer, which may be to that.
  const amount = asked("Reply to the caterer", "$120 by Friday");
  answer(amount.threadId, "Thanks, all fine.");
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  for (const { id } of [all, first, cc, two, twice, amount]) {
    expect(item(id).state).toBe("open");
    t.app.services.tracking.dismiss(id);
  }
}, 60_000);

/** Whatever the model says: it may be about something else, so the item stays and asks. */
test("an answer that doesn't name the item closes it only when nothing else is open", async () => {
  const anna = (threadId: string, at: number, body: string) =>
    box.add({
      id: `INBOX:${++n}`,
      threadId,
      from: "anna@acme.com",
      to: box.email,
      subject: "Lunch",
      date: new Date(at).toISOString(),
      body,
    });
  const lunch = asked("Confirm the stage");
  answer(lunch.threadId, "Not the stage yet.", "anna@acme.com", new Date(now + 1000).toISOString());
  anna(lunch.threadId, now + 2000, "By the way, lunch on Friday?");
  answer(lunch.threadId, "Yes, that works for me!", "anna@acme.com", new Date(now + 3000).toISOString());
  // The same once the item has changed since.
  const moved = asked("Confirm the lamps");
  anna(moved.threadId, now + 1000, "By the way, lunch on Friday?");
  t.app.services.tracking.update(moved.id, { urgent: false, status: "Anna still waits" }, { owner: true });
  answer(moved.threadId, "Yes, that works for me!", "anna@acme.com", new Date(now + 3000).toISOString());
  // The same, all of it before the item was made.
  const threadId = `<late${++n}@acme.com>`;
  anna(threadId, now - 3_000_000, "Could you confirm the lights?");
  anna(threadId, now - 2_000_000, "And lunch on Friday?");
  answer(threadId, "Yes, that works for me!", "anna@acme.com", new Date(now - 1_000_000).toISOString());
  const late = t.app.services.tracking.track(
    t.mainChatId,
    { title: "Confirm the lights", status: "Anna waits", sourceRef: `gmail:${threadId}` },
    { auto: true },
  ).item;
  const both = asked("Confirm the curtain");
  box.mail.find((m) => m.threadId === both.threadId)!.body = "Could you confirm the curtain? And shall we have lunch?";
  answer(both.threadId, "Yes, sure!");
  const pair = asked("Confirm the chairs");
  const other = t.app.services.tracking.track(t.mainChatId, { title: "Send Anna the tables", status: "Anna waits", sourceRef: `gmail:${pair.threadId}-2` }, { auto: true }).item; // prettier-ignore
  t.app.services.db.query("UPDATE tracking_items SET source_ref = ? WHERE id = ?").run(`gmail:${pair.threadId}`, other.id);
  answer(pair.threadId, "Yes, done!");
  // Requests without a question mark.
  const wrote = (title: string, body: string) => {
    const x = asked(title);
    box.mail.find((m) => m.threadId === x.threadId)!.body = body;
    answer(x.threadId, "Yes, will do, all fine!");
    return x;
  };
  const list = wrote("Confirm the candles", "Could you confirm the candles? And please send me the guest list.");
  const please = wrote("Confirm the flowers", "Hi Anna,\nPlease confirm the flowers. Also send me the guest list by Friday.");
  // Promised to Anna in a chat.
  t.app.services.promises.add({ by: "person", who: "Anna", address: "", what: "Send the photos", day: "2027-01-08", quote: "x", writtenAt: 1, from: "chat", sourceRef: "chat:x", mailId: "" }); // prettier-ignore
  const told = wrote("Confirm the ribbon", "Could you confirm the ribbon?");
  const ids = [lunch, moved, late, both, pair, other, list, please, told].map((x) => x.id);
  allSettled();
  await tick();
  for (const id of ids) {
    expect(item(id).state, item(id).title).toBe("open");
    expect(item(id).status, item(id).title).toMatch(/^Is this done\? You answered on \w+, \w+ \d+ · Anna /);
  }
  // Once closed and brought back, the question is gone.
  const { item: closed } = await t.host.call("tracking.setDone", { id: both.id, done: true });
  expect(closed).toMatchObject({ state: "done", status: "Anna needs a yes by Friday" });
  t.app.services.promises.forget("chat");
  await t.host.call("tracking.setDone", { id: both.id, done: false });
  expect(item(both.id).status).toBe("Anna needs a yes by Friday");
  for (const id of ids) t.app.services.tracking.dismiss(id);
}, 60_000);

test("a word of thanks in between is no second question, filler is no name", async () => {
  const anna = (threadId: string, ms: number, body: string) =>
    box.add({
      id: `INBOX:${++n}`,
      threadId,
      from: "anna@acme.com",
      to: box.email,
      subject: "Re",
      date: new Date(now + ms).toISOString(),
      body,
    });
  const at = (ms: number) => new Date(now + ms).toISOString();
  const a = asked("Confirm the lights");
  anna(a.threadId, 1000, "Great, thanks!");
  answer(a.threadId, "Yes, go ahead.", "anna@acme.com", at(2000));
  const b = asked("Tell Anna if the evening works for the lights");
  anna(b.threadId, 1000, "And lunch on Friday?");
  answer(b.threadId, "Yes, that works for me!", "anna@acme.com", at(2000));
  allSettled();
  await tick();
  expect(t.fake.answeringRequests).toHaveLength(1);
  expect(item(a.id).state).toBe("done");
  expect(item(b.id).state).toBe("open");
  t.app.services.tracking.dismiss(b.id);
}, 60_000);

test("two people's To-dos are never judged in one run", async () => {
  const a = asked("Confirm the hall");
  const threadId = `<b${++n}@home.com>`;
  box.add({ id: `INBOX:${++n}`, threadId, from: "Bob <bob@home.com>", to: box.email, subject: "Keys", date: new Date(now).toISOString(), body: "Keys? A2 is settled." }); // prettier-ignore
  const b = t.app.services.tracking.track(t.mainChatId, { title: "Tell Bob about the keys", status: "Bob waits", sourceRef: `gmail:${threadId}` }, { auto: true }).item; // prettier-ignore
  answer(a.threadId, "I'll look at it.");
  answer(threadId, "They're under the mat.", "Bob <bob@home.com>");
  says({ settled: false, quote: "" });
  await tick();
  expect(t.fake.answeringRequests).toHaveLength(2);
  for (const r of t.fake.answeringRequests) expect(r.lastUser.includes("A2 is settled") && r.lastUser.includes("the hall")).toBe(false);
  for (const id of [a.id, b.id]) t.app.services.tracking.dismiss(id);
}, 60_000);

test("they wrote twice: an answer that names the item is judged, with what they asked", async () => {
  const { threadId, id } = asked("Confirm the lights with Anna");
  box.add({
    id: `INBOX:${++n}`,
    threadId,
    from: "Anna Smith <anna@acme.com>",
    to: box.email,
    subject: "Re",
    date: new Date(now + 1000).toISOString(),
    body: "Any news? And lunch on Friday?",
  });
  answer(threadId, "Hi Anna, yes, the lights are fine.", "anna@acme.com", new Date(now + 2000).toISOString());
  says({ settled: true, quote: "Hi Anna, yes, the lights are fine." });
  await tick();
  expect(t.fake.answeringRequests).toHaveLength(1);
  expect(t.fake.answeringRequests[0]!.lastUser).toContain("And lunch on Friday?");
  expect(item(id).state).toBe("done");
}, 60_000);

test("a run that throws counts as a try too", async () => {
  const { threadId, id } = asked();
  answer(threadId, "Yes, the venue is fine.");
  const turns = t.app.services.turns;
  const run = turns.runHidden;
  let runs = 0;
  turns.runHidden = async (h) => {
    if (h.passId?.startsWith("answered")) {
      runs++;
      throw new Error("down");
    }
    return run.call(turns, h);
  };
  for (let i = 0; i < 5; i++) await tick();
  turns.runHidden = run;
  expect(runs).toBe(3);
  expect(item(id).state).toBe("open");
  t.app.services.tracking.dismiss(id);
}, 90_000);

test("a model that doesn't answer is asked once a check-in, however many people were answered", async () => {
  const a = asked("Confirm the stage");
  answer(a.threadId, "Yes, the stage is fine.");
  const b = asked("Confirm the sound");
  box.mail.find((m) => m.threadId === b.threadId)!.from = "Bob <bob@home.com>";
  answer(b.threadId, "Yes, the sound is fine.", "Bob <bob@home.com>");
  const turns = t.app.services.turns;
  const run = turns.runHidden;
  let runs = 0;
  turns.runHidden = async (h) => {
    if (!h.passId?.startsWith("answered")) return run.call(turns, h);
    runs++;
    throw new Error("down");
  };
  await tick();
  turns.runHidden = run;
  expect(runs).toBe(1);
  // Back again: both.
  await tick();
  expect(t.fake.answeringRequests).toHaveLength(2);
  for (const { id } of [a, b]) t.app.services.tracking.dismiss(id);
}, 60_000);

test("a thread that can't be read is tried three times, and the check-in goes on", async () => {
  const { threadId, id } = asked();
  answer(threadId, "Yes, the venue is fine.");
  const read = box.provider.readThread;
  let reads = 0;
  box.provider.readThread = async () => {
    reads++;
    throw new Error("down");
  };
  for (let i = 0; i < 5; i++) expect(["no_changes", undefined]).toContain(((await tick()) as { reason?: string }).reason);
  box.provider.readThread = read;
  expect(reads).toBe(3);
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  t.app.services.tracking.dismiss(id);
}, 90_000);

test("no model is asked about a mail to someone else, one with only a quote, or someone else's mail", async () => {
  const passed = asked("Confirm the venue");
  answer(passed.threadId, "What do you think?", "Bob <bob@home.com>");
  const empty = asked("Confirm the date");
  answer(empty.threadId, "> Could you confirm the venue by Friday?");
  // Bob wrote in the thread too, and only he gets an answer.
  const group = asked("Confirm the menu");
  box.add({
    id: `INBOX:${++n}`,
    threadId: group.threadId,
    from: "Bob <bob@home.com>",
    to: box.email,
    subject: "Lunch",
    date: new Date(now + 1000).toISOString(),
    body: "Lunch?",
  });
  answer(group.threadId, "Yes, that works for me.", "Bob <bob@home.com>");
  // Under the person's own name and address, but it came in: no answer of theirs.
  const theirs = asked("Confirm the time");
  box.add({
    id: `INBOX:${++n}`,
    threadId: theirs.threadId,
    from: `"${box.email}" <${box.email}>`,
    to: "anna@acme.com",
    subject: "Re",
    date: new Date(now + 60_000).toISOString(),
    body: "Yes, all settled.",
  });
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  for (const { id } of [passed, empty, group, theirs]) {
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
  box.add({ id: `INBOX:${++n}`, ...mail, date: iso("2027-01-05T08:00") });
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
  box.add({ id: `INBOX:${++n}`, ...mail, body: "And the caterer?", date: new Date(now + 60_000).toISOString() });
  now += 120_000;
  const second = track();
  await tick();
  expect(t.fake.answeringRequests.length).toBe(0);
  expect(item(second).state).toBe("open");
}, 60_000);
