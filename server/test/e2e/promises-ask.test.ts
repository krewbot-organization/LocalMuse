// The one question about what somebody promised the person and nobody has seen (promises/ask.ts, proactive/questions.ts). Real
// server and engine; the mailbox and the model's words are scripted.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2027-01-04T07:05");
/** Each test has a week of its own, from a Monday. */
let week = 0;
const on = (weekday: number, time: string) =>
  at(`${new Date(Date.UTC(2027, 0, 4 + week * 7 + weekday)).toISOString().slice(0, 10)}T${time}`);
const day = (weekday: number) => new Date(Date.UTC(2027, 0, 4 + week * 7 + weekday)).toISOString().slice(0, 10);

let t: TestServer;
const box = new FakeMailbox("me@example.com");
const ANNA = "Anna Smith <anna@acme.com>";
const s = () => t.app.services;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  await t.host.call("promises.list", {});
  await s().checkIn.tick();
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  week++;
  t.fake.reset();
  s().promises.forget("mail");
});
afterEach(() => t.fake.reset());

let n = 0;
const mail = (threadId: string, body: string) => ({ id: `x:${++n}`, threadId, subject: "Re", date: new Date(now).toISOString(), body });
const mine = (threadId: string, body: string, to = ANNA) => box.answer({ ...mail(threadId, body), id: `Sent:${n}`, to });
const theirs = (threadId: string, body: string, from = ANNA) =>
  box.deliver({ ...mail(threadId, body), id: `INBOX:${n}`, from, to: box.email });
const go = async (weekday: number, time: string) => {
  now = on(weekday, time);
  await s().checkIn.tick();
};
/** On Monday somebody promises `what` by Wednesday; the thread it's in. */
async function promised(what = "Send the quote", from = ANNA, hour = 9) {
  const threadId = `<w${week}-${++n}@acme.com>`;
  now = on(0, `${String(hour - 1).padStart(2, "0")}:10`);
  mine(threadId, "Hello there", from);
  now += 1000;
  const line = `I'll ${what[0]!.toLowerCase()}${what.slice(1)} on ${day(2)}.`;
  theirs(threadId, line, from);
  t.fake.promising = () => ({ text: JSON.stringify([{ mail: "M1", what, day: day(2), quote: line }]) });
  await go(0, `${String(hour).padStart(2, "0")}:05`);
  expect(
    s()
      .promises.open()
      .filter((p) => p.what === what),
  ).toHaveLength(1);
  t.fake.promising = () => ({ text: "[]" });
  return threadId;
}
const asked = async () => {
  const before = s().unasked.latest(50).length;
  await s().look.tick();
  t.fake.reset();
  return s().unasked.latest(50).length > before ? s().unasked.latest(1)[0]!.text : undefined;
};
// A look of its own would have nothing to find.
const noLook = () =>
  s()
    .db.query("UPDATE kv SET value = ? WHERE key = 'look.lastSlot'")
    .run(String(now + 86_400_000));

test("the morning after the day it asks, once, and the chat's agent knows what a yes means", async () => {
  const threadId = await promised();
  await go(2, "13:05");
  noLook();
  expect(await asked()).toBeUndefined();
  await go(3, "07:05");
  noLook();
  // Not before nine.
  expect(await asked()).toBeUndefined();
  expect(s().look.nextDueAt()).toBe(on(3, "09:00"));
  now = on(3, "09:00");
  const alert = t.host.waitFor((e) => e.type === "alert", 10_000);
  const text = await asked();
  expect(text).toBe(
    `Anna Smith said you'd have this by ${new Date(`${day(2)}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })}: “Send the quote”. I haven't seen it yet. Should I ask?`,
  );
  expect((await alert) as unknown).toMatchObject({ body: text });
  const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
  expect(textOf(messages.at(-1)!)).toBe(text!);
  let seen = "";
  t.fake.enqueue((req) => ((seen = JSON.stringify(req.body)), { text: "Here's a draft." }));
  await t.ask(t.mainChatId, "yes");
  expect(seen).toContain(JSON.stringify(`a reply to anna@acme.com, threadId "${threadId}"`).slice(1, -1));
  now = on(3, "15:00");
  noLook();
  expect(await asked()).toBeUndefined();
  await go(4, "09:05");
  noLook();
  expect(await asked()).toBeUndefined();
}, 60_000);

test('the answer "I have it" closes it; not in a reply that has read a mail', async () => {
  const thread = await promised();
  await go(2, "13:05");
  await go(3, "09:05");
  noLook();
  expect(await asked()).toContain("Send the quote");
  const { id } = s().promises.open()[0]!;
  const results: string[] = [];
  const done = { name: "mcp__krewbot__promises", input: { action: "done", id } };
  const keep = (req: { toolResults: Array<{ text: string }> }) => void results.push(...req.toolResults.map((r) => r.text));
  t.fake.enqueue(
    { tools: [{ name: "mcp__krewbot__mail_read", input: { threadId: thread } }] },
    { tools: [done] },
    (req) => (keep(req), { text: "Ok." }),
  );
  await t.ask(t.mainChatId, "I have it already");
  expect(results.join()).toContain("Not in a reply that has read mail");
  expect(s().promises.open()).toHaveLength(1);

  // The next week's, with nothing read.
  s().promises.forget("mail");
  week++;
  results.length = 0;
  await promised();
  await go(2, "13:05");
  await go(3, "09:05");
  noLook();
  expect(await asked()).toContain("Send the quote");
  const input = { ...done.input, id: s().promises.open()[0]!.id };
  // Only what the question was about.
  const other = s().promises.add({ by: "person", who: "Anna", address: "anna@acme.com", what: "Send the quote back", day: day(6), quote: "y", writtenAt: now, from: "mail", sourceRef: "gmail:y", mailId: "y" })!; // prettier-ignore
  const both = [input, { action: "done", id: other }].map((i) => ({ ...done, input: i }));
  t.fake.enqueue({ tools: both }, (req) => (keep(req), { text: "Ok." }));
  await t.ask(t.mainChatId, "I have it already");
  expect(results[0]).toContain("Done.");
  expect(results[1]).toContain("Not in a reply that has read mail");
  expect(s().promises.list()).toMatchObject([
    { id: other, state: "open" },
    { id: input.id, state: "done" },
  ]);
  // Still from outside for whatever else the turn does.
  expect(s().approvals.writesFromOutside(t.mainChatId)).toBe(true);
}, 60_000);

test("nothing is asked once there's been something about it", async () => {
  const cases: Array<[string, (thread: string) => void]> = [
    ["an answer in the thread that settles nothing", (th) => theirs(th, "I'm ill this week, sorry.")],
    ["a mail of its own about it", () => theirs(`<new${++n}@acme.com>`, "The quote went out by post.")],
    ["a mail of its own with a link", () => theirs(`<new${++n}@acme.com>`, "As discussed: https://files.example/q")],
    ["the person asked already", () => mine(`<new${++n}@acme.com>`, "Any news about the quote?")],
    ["a colleague's answer in the thread", (th) => theirs(th, "Here you go.", "Bob <bob@acme.com>")],
    ["a mail that names it in its subject", () => void (theirs(`<new${++n}@acme.com>`, "As promised."), (box.mail.at(-1)!.subject = "Your quote"))], // prettier-ignore
    ["one archived before any check-in saw it", () => void (theirs(`<new${++n}@acme.com>`, "The quote went out."), Object.assign(box.mail.at(-1)!, { seq: 0, id: `Archive:${n}` }))], // prettier-ignore
    ["the promise's own mail archived, and an answer", (th) => void (box.mail.filter((m) => m.threadId === th).forEach((m) => (m.id = `Archive:${m.id.split(":")[1]}`)), theirs(th, "Done."))], // prettier-ignore
  ];
  for (const [name, happens] of cases) {
    week++;
    const thread = await promised();
    await go(2, "09:05");
    now = on(2, "20:00");
    happens(thread);
    await go(3, "09:05");
    noLook();
    expect(await asked(), name).toBeUndefined();
    s().promises.forget("mail");
  }
  // About something else, in another thread: it's asked.
  week++;
  await promised();
  await go(2, "09:05");
  theirs(`<new${++n}@acme.com>`, "Lunch tomorrow?");
  await go(3, "09:05");
  noLook();
  expect(await asked()).toContain("Send the quote");
}, 120_000);

test("what came after the last check-in counts too; what can't be read is no answer, and it looks again later", async () => {
  await promised();
  await go(2, "13:05");
  await go(3, "07:05");
  noLook();
  now = on(3, "08:30");
  theirs(`<new${++n}@acme.com>`, "Here's the quote: https://files.example/q");
  now = on(3, "09:00");
  expect(s().look.nextDueAt()).toBe(now);
  expect(await asked()).toBeUndefined();
  expect(s().look.nextDueAt()).toBeUndefined();

  s().promises.forget("mail");
  week++;
  await promised();
  await go(3, "09:05");
  noLook();
  for (const broken of ["searchMail", "readThread"] as const) {
    const works = box.provider[broken];
    box.provider[broken] = async () => {
      throw new Error("down");
    };
    try {
      expect(await asked(), broken).toBeUndefined();
    } finally {
      box.provider[broken] = works as never;
    }
    // Not at every tick.
    expect(await asked(), broken).toBeUndefined();
    expect(s().look.nextDueAt()).toBe(now + 2 * 3_600_000);
    now += 2 * 3_600_000;
    noLook();
  }
  expect(await asked()).toContain("Send the quote");
}, 90_000);

test("two days at most, not after a look's message about it, and never with a guest on the assistant", async () => {
  await promised();
  await go(3, "11:05");
  noLook();
  const { interests } = s();
  const shared = interests.shared;
  interests.shared = () => true;
  try {
    expect(await asked()).toBeUndefined();
  } finally {
    interests.shared = shared;
  }
  await go(5, "09:05");
  noLook();
  expect(await asked()).toBeUndefined();

  s().promises.forget("mail");
  week++;
  const thread = await promised();
  s().unasked.put({ source: `gmail:${thread}`, passId: "x", text: "Anna's quote is due today." });
  await go(3, "09:05");
  noLook();
  expect(await asked()).toBeUndefined();
}, 90_000);

test("a promise asked about before doesn't hold up another's question", async () => {
  await promised();
  await go(3, "09:05");
  noLook();
  expect(await asked()).toContain("Send the quote");
  const [first] = s().promises.open();
  // Put off, and late again with somebody else's.
  s().promises.move(first!.id, { day: day(7), quote: "x", writtenAt: now, mailId: first!.mailId });
  week++;
  await promised("Return the key", "Bob <bob@home.com>");
  s().promises.move(first!.id, { day: day(2), quote: "x", writtenAt: now, mailId: first!.mailId });
  await go(3, "09:05");
  noLook();
  const text = await asked();
  expect(text).toContain("Return the key");
  expect(text).not.toContain("Send the quote");
}, 90_000);

test("several are one message; it counts toward the day's number", async () => {
  await promised();
  await promised("Return the key", "Bob <bob@home.com>", 11);
  await go(3, "09:05");
  noLook();
  const text = await asked();
  expect(text).toContain("- Anna Smith, by ");
  expect(text).toContain("- Bob, by ");
  expect(text).toContain("Should I ask them?");
  expect(s().unasked.full(1)).toBe(true);
}, 60_000);

test("what happens while it looks in the mail counts: a guest, the switch, a turn, a look, a second tick", async () => {
  await promised();
  await go(3, "09:05");
  const { interests, look, promises } = s();
  const works = box.provider.searchMail;
  let searches = 0;
  /** Ticks, and while the mailbox is being searched, `happens`. */
  const during = async (happens: () => unknown) => {
    noLook();
    let once = false;
    searches = 0;
    box.provider.searchMail = async (...args) => {
      searches++;
      if (!once) {
        once = true;
        await happens();
      }
      return works(...args);
    };
    try {
      return await asked();
    } finally {
      box.provider.searchMail = works;
    }
  };
  const again = () => (now += 2 * 3_600_000);

  const shared = interests.shared;
  expect(await during(() => (interests.shared = () => true))).toBeUndefined();
  interests.shared = shared;
  again();
  expect(await during(() => s().settings.file.update((d) => void (d.promises = { ...d.promises, mail: false })))).toBeUndefined();
  await s().settings.file.update((d) => void (d.promises = { ...d.promises, mail: true }));
  // Turned off, what was noted is gone, and turned on it starts from then.
  s().promises.forget("mail");
  week++;
  await go(0, "07:05");
  await promised();
  await go(3, "09:05");

  // A look that may be about to send its own: it waits, and not for two hours.
  const state = look as unknown as { running: boolean };
  expect(await during(() => (state.running = true))).toBeUndefined();
  state.running = false;
  expect(look.nextDueAt()).toBeLessThanOrEqual(now);
  const busy = s().turns.busyCount;
  expect(await during(() => (s().turns.busyCount = () => 1))).toBeUndefined();
  s().turns.busyCount = busy;

  // A second tick meanwhile sends nothing of its own, and doesn't search the mail again.
  const before = s().unasked.latest(50).length;
  let twice = 0;
  const meanwhile = async () => {
    const was = searches;
    await look.tick();
    twice = searches - was;
  };
  expect(await during(meanwhile)).toContain("Send the quote");
  expect(twice).toBe(0);
  expect(s().unasked.latest(50)).toHaveLength(before + 1);

  // Put off while it looks.
  s().promises.forget("mail");
  week++;
  await promised();
  await go(3, "09:05");
  const { id, mailId } = promises.open()[0]!;
  expect(await during(() => promises.move(id, { day: day(6), quote: "x", writtenAt: now, mailId }))).toBeUndefined();
}, 120_000);

test("one that may be done already is asked about in To-do only", async () => {
  await promised();
  s().promises.maybeDone(s().promises.open()[0]!.id);
  await go(3, "09:05");
  noLook();
  expect(await asked()).toBeUndefined();
}, 60_000);

test("with a mail app that can't be read, signed out or off for the Feed, nothing is asked", async () => {
  await promised();
  await go(3, "09:05");
  const { connectors } = s();
  const works = connectors.mailAppSources;
  // In the background such an app isn't listed at all.
  connectors.mailAppSources = (_, opts) => (opts?.background ? [] : [{ label: "Gmail", why: "needs the person to sign in again" }]);
  try {
    noLook();
    expect(await asked()).toBeUndefined();
  } finally {
    connectors.mailAppSources = works;
  }
  now += 2 * 3_600_000;
  noLook();
  expect(await asked()).toContain("Send the quote");
}, 60_000);
