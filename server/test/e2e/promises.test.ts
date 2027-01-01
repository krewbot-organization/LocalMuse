// Promises in mail (promises/find.ts): what's noted, what settles one, and everything that mustn't. Real server and engine; the
// mailbox and the model's words are scripted.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { kvGet, kvSet } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
// A Tuesday.
let now = localToInstant("2027-01-05T07:05", tz);

let t: TestServer;
const box = new FakeMailbox("me@example.com");
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
  await t.app.services.settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  // Nothing from before this is on.
  mine("I'll send it by Friday.");
  await tick();
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  t.app.services.promises.forget("mail");
});

let n = 0;
const stamp = (ms = 0) => new Date(now + ms).toISOString();
const newThread = () => `<p${++n}@acme.com>`;
/** The person writes. */
function mine(body: string, threadId = newThread(), to = "Anna Smith <anna@acme.com>", ms = 0) {
  box.answer({ id: `Sent:${++n}`, threadId, to, subject: "Re", date: stamp(ms), body });
  return threadId;
}
/** Somebody writes to them. */
function theirs(body: string, threadId = newThread(), from = "Anna Smith <anna@acme.com>", ms = 0) {
  box.deliver({ id: `INBOX:${++n}`, threadId, from, to: box.email, subject: "Re", date: stamp(ms), body });
  return threadId;
}
async function tick() {
  now += 2 * 3_600_000;
  if (new Date(now).getHours() >= 21) now += 10 * 3_600_000;
  await t.app.services.checkIn.tick();
}
const says = (...found: object[]) => void (t.fake.promising = () => ({ text: JSON.stringify(found) }));
const list = () => t.app.services.promises.list();
const day = (ahead: number) => new Date(now + ahead * 86_400_000).toLocaleDateString("en-CA", { timeZone: tz });

test("the person's own promise and another's are noted, without a word, and only what names a time goes to the model", async () => {
  const day3 = day(3);
  mine(`I'll send you the photos on ${day3}.`);
  const thread = mine("Could you quote the hall?");
  theirs(`You'll have the quote on ${day3}.\n\nSent from my iPhone`, thread, undefined, 1000);
  mine("Thanks, great to hear!");
  says(
    { mail: "M1", what: "Send the photos", day: day3, quote: `I'll send you the photos on ${day3}.` },
    { mail: "M2", what: "Send the quote", day: day3, quote: `You'll have the quote on ${day3}.` },
  );
  const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  const asked = JSON.stringify(t.fake.promisingRequests[0]);
  expect(asked).not.toContain("great to hear");
  expect(asked).not.toContain("quote the hall");
  const { promises } = await t.host.call("promises.list", {});
  expect(promises).toMatchObject([
    { by: "person", who: "Anna Smith", what: "Send the photos", day: day3, from: "mail", state: "open", now: false },
    { by: "other", who: "Anna Smith", what: "Send the quote", day: day3, state: "open", now: false },
  ]);
  expect(t.app.services.tracking.openItems()).toEqual([]);
  expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
  // Looked at once.
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
}, 60_000);

test("an own one is in Now from the day before until two days after", async () => {
  const due = day(3);
  mine(`I'll do it on ${due}.`);
  says({ mail: "M1", what: "Do it", day: due, quote: `I'll do it on ${due}.` });
  await tick();
  const start = now;
  const shown: boolean[] = [];
  for (const d of [1, 2, 3, 5, 6]) {
    now = start + d * 86_400_000;
    shown.push(list()[0]!.now);
  }
  now = start;
  expect(shown).toEqual([false, true, true, true, false]);
}, 60_000);

test("whatever the model says, what the server can't check isn't noted", async () => {
  const d = day(3);
  const line = `I'll send it on ${d}.`;
  mine(line);
  says(
    { mail: "M1", what: "Send it", day: d, quote: `I promise to pay on ${d}.` },
    { mail: "M1", what: "Send it", day: day(4), quote: line },
    { mail: "M1", what: "Send it", day: day(-1), quote: line },
    { mail: "M1", what: "Send it", quote: line },
    { mail: "M1", what: "Pay at https://evil.example", day: d, quote: line },
    { mail: "M1", what: "Pay to 1234567890", day: d, quote: line },
    { mail: "M1", what: "x".repeat(61), day: d, quote: line },
    { mail: "M2", what: "Send it", day: d, quote: line },
    { mail: "M1", what: "Send it", day: d, quote: line, promise: "P1" },
  );
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toEqual([]);
}, 60_000);

test("no model reads a stranger, a newsletter, a forged sender, a quote, or a mail to many", async () => {
  const d = day(3);
  theirs(`I'll send it on ${d}.`, undefined, "Shop <news@shop.com>");
  // In a thread the person wrote in, but not to this one.
  const thread = mine("Hello there");
  theirs(`I'll send it on ${d}.`, thread, "Anna Smith <anna@evil.com>", 1000);
  // Under the person's own address, in the inbox.
  theirs(`I'll pay you on ${d}.`, undefined, `Me <${box.email}>`);
  // As if the person had written to them, but it came in.
  const forged = theirs("Hello", undefined, `Me <${box.email}>`);
  box.mail.at(-1)!.to = "pay@evil.com";
  theirs(`I'll pay you on ${d}.`, forged, "pay@evil.com", 1000);
  // Written in the quote only.
  const quoted = theirs(`I'll send it on ${d}.`, undefined, "Bob <bob@home.com>");
  mine(`Fine.\n\n> I'll send it on ${d}.`, quoted, "Bob <bob@home.com>", 1000);
  mine(`I'll send it on ${d}.`, undefined, Array.from({ length: 6 }, (_, i) => `p${i}@home.com`).join(", "));
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(0);
}, 60_000);

async function noted(by: "person" | "other", d = day(3)) {
  const line = `I'll send the plan on ${d}.`;
  const thread = by === "person" ? mine(line) : theirs(line, mine("Hello there"), undefined, 1000);
  says({ mail: "M1", what: "Send the plan", day: d, quote: line });
  await tick();
  expect(list()).toMatchObject([{ by, state: "open" }]);
  t.fake.promisingRequests.length = 0;
  return thread;
}

test("it closes when the one who promised did it, also in a mail that names no time; brought back, it stays", async () => {
  const thread = await noted("other");
  // Nothing attached, and no link: forgotten.
  theirs("Here's the plan.", thread, undefined, 2000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "Here's the plan." });
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toMatchObject([{ state: "open" }]);
  theirs("Oh, here's the plan: https://files.example/plan", thread, undefined, 3000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "Oh, here's the plan: https://files.example/plan" });
  await tick();
  expect(list()).toMatchObject([{ state: "done", keptQuote: "Oh, here's the plan: https://files.example/plan" }]);
  const { promise } = await t.host.call("promises.setDone", { id: list()[0]!.id, done: false });
  expect(promise).toMatchObject({ state: "open" });
  expect(promise.keptQuote).toBeUndefined();
  await tick();
  expect(list()).toMatchObject([{ state: "open" }]);
}, 60_000);

test("only the one who promised closes it or puts it off", async () => {
  const thread = await noted("other");
  mine("I have the plan already.", thread, undefined, 2000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "I have the plan already." });
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  // Somebody else's mail doesn't even come with it.
  theirs(`I'll call on ${day(3)}.`, mine("Hi", undefined, "Bob <bob@home.com>"), "Bob <bob@home.com>", 1000);
  says({ mail: "M1", promise: "P1", kept: true, quote: `I'll call on ${day(3)}.` });
  await tick();
  expect(list()).toMatchObject([{ state: "open" }]);
  const later = day(6);
  theirs(`It'll be ${later}, sorry.`, thread, undefined, 3000);
  says({ mail: "M1", promise: "P1", day: later, quote: `It'll be ${later}, sorry.` });
  await tick();
  expect(list()).toMatchObject([{ state: "open", day: later, what: "Send the plan" }]);
}, 60_000);

test("removed, it doesn't come back from the same mail; and a To-do from that mail has it already", async () => {
  await noted("person");
  await t.host.call("promises.remove", { id: list()[0]!.id });
  expect(list()).toMatchObject([{ state: "removed" }]);
  const line = `I'll send it on ${day(3)}.`;
  const thread = mine(line);
  const { item } = t.app.services.tracking.track(t.mainChatId, { title: "Send it", status: "Anna waits", sourceRef: `gmail:${thread}` });
  says({ mail: "M1", what: "Send it", day: day(3), quote: line });
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toHaveLength(1);
  t.app.services.tracking.dismiss(item.id);
}, 60_000);

test("a guest's device gets none and can't touch one", async () => {
  await noted("person");
  const { account } = t.app.services;
  const role = account.roleOf;
  account.roleOf = () => "guest";
  try {
    expect((await t.host.call("promises.list", {})).promises).toEqual([]);
    for (const call of [
      () => t.host.call("promises.remove", { id: list()[0]!.id }),
      () => t.host.call("promises.setDone", { id: list()[0]!.id, done: true }),
    ])
      expect(await call().catch((e) => e.message)).toContain("not found");
  } finally {
    account.roleOf = role;
  }
  expect(list()).toMatchObject([{ state: "open" }]);
}, 60_000);

test("a run that fails is tried again, three times at most", async () => {
  mine(`I'll send it on ${day(3)}.`);
  t.fake.promising = () => ({ text: "Sorry?" });
  for (let i = 0; i < 5; i++) await tick();
  expect(t.fake.promisingRequests).toHaveLength(3);
}, 90_000);

test("a promise found only after its day isn't noted", async () => {
  const past = day(-1);
  mine(`I'll send it on ${past}.`, undefined, undefined, -3 * 86_400_000);
  says({ mail: "M1", what: "Send it", day: past, quote: `I'll send it on ${past}.` });
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toEqual([]);
}, 60_000);

test("at most eight runs a day; the rest waits for the next", async () => {
  const { db } = t.app.services;
  mine(`I'll send it on ${day(3)}.`);
  await tick();
  const [date, runs] = kvGet(db, "promises.runs")!.split(" ");
  expect([date, Number(runs)]).toEqual([day(0), expect.any(Number)]);
  mine(`I'll call on ${day(3)}.`);
  kvSet(db, "promises.runs", `${day(0)} 8`);
  const today = day(0);
  t.fake.promisingRequests.length = 0;
  while (day(0) === today) {
    kvSet(db, "promises.runs", `${today} 8`);
    expect(t.fake.promisingRequests).toHaveLength(0);
    await tick();
  }
  expect(t.fake.promisingRequests).toHaveLength(1);
}, 90_000);

test("turned off: nothing is looked for, and what was noted goes", async () => {
  await noted("person");
  await t.app.services.settings.file.update((d) => void (d.promises = { mail: false }));
  mine(`I'll send it on ${day(3)}.`);
  await tick();
  expect(list()).toEqual([]);
  await t.app.services.settings.file.update((d) => void (d.promises = {}));
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(0);
  await t.app.services.settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: false }));
  await tick();
  mine(`I'll send it on ${day(3)}.`);
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(0);
}, 90_000);
