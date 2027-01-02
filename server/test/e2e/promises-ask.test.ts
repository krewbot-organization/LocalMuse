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

test("put off and late again, it's asked about again, with somebody else's", async () => {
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
  expect(text).toContain("Send the quote");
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

test("one that may have come already isn't asked about", async () => {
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

/** The person promises somebody something by Wednesday: on `made`, a day of this week. */
const own = (what: string, o: { who?: string; made?: number; day?: string; from?: "mail" | "text" | "chat"; by?: "person" | "other"; ref?: string } = {}) =>
  s().promises.add({
    by: o.by ?? "person", who: o.who ?? "Anna Smith", address: o.from === "chat" ? "" : o.who ? `${o.who.split(" ")[0]!.toLowerCase()}@home.com` : "anna@acme.com", what, day: o.day ?? day(2), quote: what,
    writtenAt: on(o.made ?? 0, "08:00"), from: o.from ?? "mail", sourceRef: o.ref ?? `gmail:own${++n}`, mailId: o.from && o.from !== "mail" ? "" : `own${n}`,
  })!; // prettier-ignore
const said = (d: number) =>
  new Date(`${day(d)}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
/** At this time, what the chat says, if anything. */
const says = async (weekday: number, time: string) => {
  await go(weekday, time);
  noLook();
  return asked();
};

test("an own promise is said on the morning of its day, once; the agent knows which one it is", async () => {
  // What earlier tests said there has reached the agent.
  await t.ask(t.mainChatId, "Hello");
  const id = own("Send the photos");
  expect(await says(1, "09:05")).toBeUndefined();
  expect(await says(2, "07:05")).toBeUndefined();
  expect(await says(2, "09:05")).toBe(
    "You told Anna Smith you'd do this by today: “Send the photos”. Should I help with it, or is it done?",
  );
  const results: string[] = [];
  let body = "";
  t.fake.enqueue(
    (req) => ((body = JSON.stringify(req.body)), { tools: [{ name: "mcp__krewbot__promises", input: { action: "done", id } }] }),
    (req) => (results.push(...req.toolResults.map((r) => r.text)), { text: "Good." }),
  );
  await t.ask(t.mainChatId, "It's done");
  expect(body).toContain(`(promise ${id})`);
  expect(results.join()).toContain("Done.");
  expect(s().promises.open()).toEqual([]);
  expect(await says(3, "09:05")).toBeUndefined();
}, 90_000);

test("made that same day, it isn't said; missed on its day, it is for two more, with the day", async () => {
  own("Send the photos", { made: 2 });
  expect(await says(2, "13:05")).toBeUndefined();
  expect(await says(3, "09:05")).toBeUndefined();
  own("Call the bank");
  expect(await says(4, "09:05")).toBe(
    `You told Anna Smith you'd do this by ${said(2)}: “Call the bank”. Should I help with it, or is it done?`,
  );
  own("Pay the deposit");
  expect(await says(5, "09:05")).toBeUndefined();
}, 90_000);

test("several own ones are one message, three by name, and the kind somebody else promised is another", async () => {
  for (const what of ["Send the photos", "Call the bank", "Pay the deposit", "Return the key", "Book the hall"]) own(what, { who: "Bob" });
  await promised();
  expect(await says(2, "09:05")).toBe(
    "You said you'd do these by today:\n- Bob: “Send the photos”\n- Bob: “Call the bank”\n- Bob: “Pay the deposit”\n- and 2 more. Ask me for the rest.\n\nShould I help with any of them? You can also tell me what's done.",
  );
  s().promises.forget("mail");
  week++;
  own("Send the photos", { day: day(1) });
  own("Call the bank", { who: "Bob" });
  expect(await says(2, "09:05")).toBe(
    `You said you'd do these:\n- Anna Smith, by ${said(1)}: “Send the photos”\n- Bob, by today: “Call the bank”\n\nShould I help with any of them? You can also tell me what's done.`,
  );
}, 90_000);

test("with a guest on the assistant an own one isn't said", async () => {
  own("Send the photos");
  const { interests } = s();
  const shared = interests.shared;
  interests.shared = () => true;
  try {
    expect(await says(2, "09:05")).toBeUndefined();
  } finally {
    interests.shared = shared;
  }
  expect(await says(2, "11:05")).toContain("Send the photos");
}, 60_000);

test("what was told in a chat is asked about by name, unless a mail from them has it", async () => {
  s().promises.forget("chat");
  own("Send the quote", { by: "other", who: "Marco Rossi", from: "chat", ref: "chat:x" });
  expect(await says(3, "09:05")).toBe(
    `Marco Rossi said you'd have this by ${said(2)}: “Send the quote”. I haven't seen it yet. Should I ask?`,
  );
  s().promises.forget("chat");
  week++;
  own("Send the quote", { by: "other", who: "Marco Rossi", from: "chat", ref: "chat:x" });
  now = on(1, "10:00");
  theirs(`<m${week}@x.com>`, "Hello, the quote is below: 300 in all.", "Marco Rossi <marco@rossi.it>");
  expect(await says(3, "09:05")).toBeUndefined();
  // A middle name isn't in every From. Of somebody with only a first name, a file alone says nothing.
  s().promises.forget("chat");
  week++;
  own("Send the plan", { by: "other", who: "Anna Maria Smith", from: "chat", ref: "chat:x" });
  own("Return the drill", { by: "other", who: "Marco", from: "chat", ref: "chat:x" });
  now = on(1, "10:00");
  theirs(`<m${week}@x.com>`, "Here's the plan, as you wanted it.");
  for (let i = 0; i < 9; i++) theirs(`<h${week}${i}@x.com>`, "Your stay", "Marco Polo Hotel <desk@marcopolo.example>");
  expect(await says(3, "09:05")).toBe(`Marco said you'd have this by ${said(2)}: “Return the drill”. I haven't seen it yet. Should I ask?`);
  s().promises.forget("chat");
}, 90_000);

test("somebody known by a number only is called by it", async () => {
  own("Bring the ladder", { who: "+15550100", from: "text", ref: "text:+15550100" });
  expect(await says(2, "09:05")).toBe(
    "You told +15550100 you'd do this by today: “Bring the ladder”. Should I help with it, or is it done?",
  );
  s().promises.forget("text");
}, 60_000);

test("put off after it was said, it's said once more on the new day", async () => {
  const id = own("Send the photos");
  own("Send the quote", { by: "other", who: "Marco Rossi", from: "chat", ref: "chat:x" });
  expect(await says(2, "09:05")).toContain("by today: “Send the photos”");
  expect(await says(3, "09:05")).toContain("Marco Rossi said you'd have this");
  for (const p of s().promises.open())
    s().promises.move(p.id, { day: day(p.id === id ? 5 : 4), quote: "x", writtenAt: now, mailId: p.mailId });
  expect(await says(4, "09:05")).toBeUndefined();
  await t.ask(t.mainChatId, "Hello");
  expect(await says(5, "09:05")).toBe(
    "You told Anna Smith you'd do this by today: “Send the photos”. Should I help with it, or is it done?",
  );
  expect(await says(5, "13:05")).toBe(
    `Marco Rossi said you'd have this by ${said(4)}: “Send the quote”. I haven't seen it yet. Should I ask?`,
  );
  expect(await says(6, "09:05")).toBeUndefined();
  s().promises.forget("chat");
}, 90_000);

const closing = async (said: string, id: string) => {
  const results: string[] = [];
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__promises", input: { action: "done", id } }] }, (req) => {
    results.push(...req.toolResults.map((r) => r.text));
    return { text: "Good." };
  });
  await t.ask(t.mainChatId, said);
  return results.join();
};

test("an answer to an earlier message still closes what it names, that day and the next", async () => {
  for (const [weekday, time] of [
    [2, "13:05"],
    [3, "09:05"],
  ] as const) {
    await t.ask(t.mainChatId, "Hello");
    const id = own("Send the photos", { who: "Bob" });
    own("Send the quote", { by: "other", who: "Marco Rossi", from: "chat", ref: "chat:x", day: day(weekday - 1) });
    expect(await says(2, "09:05")).toContain("Send the photos");
    expect(await says(weekday, time)).toContain("Send the quote");
    expect(await closing("I sent Bob the photos already", id)).toContain("Done.");
    s().promises.forget("chat");
    week++;
  }
}, 90_000);

test("with two of the same person, a bare answer closes only the one just asked about", async () => {
  await t.ask(t.mainChatId, "Hello");
  const photos = own("Send the photos");
  own("Return the key", { by: "other", from: "chat", ref: "chat:x", day: day(1) });
  expect(await says(2, "09:05")).toContain("Send the photos");
  expect(await says(2, "13:05")).toContain("Return the key");
  expect(await closing("I have it already", photos)).toContain("Ask the user first");
  expect(s().promises.open()).toHaveLength(2);
  s().promises.forget("chat");
  s().promises.forget("mail");

  // The one just asked about: closed.
  week++;
  const other = own("Send the photos");
  const again = own("Return the key", { by: "other", from: "chat", ref: "chat:x", day: day(1) });
  expect(await says(2, "09:05")).toContain("Send the photos");
  expect(await says(2, "13:05")).toContain("Return the key");
  // In its own words too the name alone fits both.
  expect(await closing("Anna brought it back yesterday", other)).toContain("Ask the user first");
  expect(await closing("I have it already, the key", again)).toContain("Done.");
  // Closed, it still isn't clear that the other one is meant. Asked with its words, a yes in any language is.
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__promises", input: { action: "done", id: other } }] }, (req) => ({
    text: `Meinst du ${/“[^”]+”/.exec(req.toolResults.at(-1)!.text)![0]} (Anna)?`,
  }));
  await t.ask(t.mainChatId, "Anna brought it back yesterday");
  expect(await closing("Ja", other)).toContain("Done.");
  s().promises.forget("chat");
}, 90_000);

test("one from a text: first the newer texts of its chat are looked at; without the Mac nothing is said", async () => {
  const { mac, promises } = s();
  const calls: unknown[] = [];
  let hits: unknown[] = [];
  const connect = () =>
    mac.register("fake", ["mac_messages_since"], (e) => {
      const event = e as unknown as { type: string; callId: string; args: unknown };
      if (event.type !== "mac.call") return;
      calls.push(event.args);
      const text = JSON.stringify({ cursor: `c${calls.length}`, more: false, contacts: true, hits });
      queueMicrotask(() => mac.result("fake", event.callId, { text }));
      hits = [];
    });
  const late = () => {
    promises.forget("text");
    const id = own("Bring the ladder", { by: "other", from: "text", ref: "text:+15550100" });
    s().db.query("UPDATE promises SET address = 'text:+15550100' WHERE id = ?").run(id);
  };
  try {
    connect();
    now = on(0, "07:05");
    await s().promiseTexts.look();
    late();
    mac.unregister("fake");
    expect(await says(3, "09:05")).toBeUndefined();
    connect();
    await Bun.sleep(50);
    calls.length = 0;
    expect(await says(3, "13:05")).toBe(
      `Anna Smith said you'd have this by ${said(2)}: “Bring the ladder”. I haven't seen it yet. Should I ask?`,
    );
    expect(JSON.stringify(calls)).toContain("+15550100");

    // It has come since the last check-in, as a text that only looks like it.
    week++;
    late();
    await go(3, "08:55");
    noLook();
    now = on(3, "09:05");
    hits = [{ chat: "iMessage;-;+15550100", group: false, name: "Anna Smith", members: 1, written: true, messages: [{ guid: `g${week}`, text: "The ladder is at your door", fromMe: false, name: "Anna", from: "+15550100", hit: true, at: new Date(now - 60_000).toISOString() }] }]; // prettier-ignore
    t.fake.promising = () => ({ text: JSON.stringify([{ mail: "M1", promise: "P1", kept: true, quote: "The ladder is at your door" }]) });
    expect(await asked()).toBeUndefined();
    expect(promises.open()).toMatchObject([{ what: "Bring the ladder", maybeDone: true }]);

    // The person has asked there themselves, whatever the model makes of it.
    week++;
    late();
    await go(3, "08:55");
    noLook();
    now = on(3, "09:05");
    hits = [{ chat: "iMessage;-;+15550100", group: false, name: "Anna Smith", members: 1, written: true, messages: [{ guid: `a${week}`, text: "Any news about the ladder?", fromMe: true, hit: true, at: new Date(now - 60_000).toISOString() }] }]; // prettier-ignore
    expect(await asked()).toBeUndefined();
    expect(promises.open()).toMatchObject([{ quiet: true, maybeDone: false }]);

    // Before its day a question about it, or a picture of something else, settles nothing.
    week++;
    late();
    now = on(1, "10:00");
    const early = (text: string, files: string[] = []) => ({ guid: `e${++n}`, text, fromMe: false, name: "Anna", from: "+15550100", hit: true, at: new Date(now - 60_000).toISOString(), ...(files.length ? { attachments: files.map((name) => ({ name })) } : {}) }); // prettier-ignore
    hits = [{ chat: "iMessage;-;+15550100", group: false, name: "Anna Smith", members: 1, written: true, messages: [early("What size ladder do you need?"), early("Look at this cat", ["cat.jpg"])] }]; // prettier-ignore
    t.fake.promising = () => ({ text: "[]" });
    await s().promiseTexts.look();
    expect(hits).toEqual([]);
    expect(await says(3, "09:05")).toContain("Bring the ladder");
  } finally {
    mac.unregister("fake");
    promises.forget("text");
  }
}, 120_000);
