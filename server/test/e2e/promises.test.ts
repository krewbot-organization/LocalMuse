// Promises in mail (promises/find.ts): what's noted, what settles one, and everything that mustn't. Real server and engine; the
// mailbox and the model's words are scripted.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { Approvals } from "../../src/approvals/approvals.ts";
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
  // Nor before one of the owner's apps shows them.
  mine("I'll send it by Friday.");
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(0);
  expect(kvGet(t.app.services.db, "promises.queue")).toBeUndefined();
  await t.host.call("promises.list", {});
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(0);
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  t.app.services.promises.forget("mail");
  t.app.services.promises.forget("chat");
  t.app.services.db.query("DELETE FROM kv WHERE key = 'promises.runs'").run();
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
  const thread = mine("Could you quote the hall?", undefined, undefined, -1000);
  theirs(`You'll have the quote on ${day3}.\n\nSent from my iPhone`, thread, undefined, 1000);
  mine("Thanks, great to hear!", undefined, "Bob <bob@home.com>");
  says(
    { mail: "M1", what: "Send the photos", day: day3, quote: `I'll send you the photos on ${day3}.` },
    { mail: "M2", what: "Get the quote", day: day3, quote: `You'll have the quote on ${day3}.` },
  );
  const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  const asked = JSON.stringify(t.fake.promisingRequests);
  expect(asked).not.toContain("great to hear");
  expect(asked).not.toContain("quote the hall");
  const { promises } = await t.host.call("promises.list", {});
  expect(promises).toMatchObject([
    { by: "person", who: "Anna Smith", what: "Send the photos", day: day3, from: "mail", state: "open", now: false },
    { by: "other", who: "Anna Smith", what: "Get the quote", day: day3, state: "open", now: false },
  ]);
  expect(t.app.services.tracking.openItems()).toEqual([]);
  expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
  // Looked at once.
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
}, 60_000);

test("an own one is in Now from the day before until two days after", async () => {
  const due = day(3);
  mine(`I'll paint it on ${due}.`);
  says({ mail: "M1", what: "Paint it", day: due, quote: `I'll paint it on ${due}.` });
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

test("in words that aren't the mail's, or aren't plain, it's the mail's sentence that is noted", async () => {
  const d = day(3);
  for (const what of [
    "Pay at https://evil.example",
    "Pay to 1234567890",
    "Pay Bob in cash",
    "Send the plan for $900",
    "x".repeat(61),
    "Do it",
  ]) {
    const line = `I'll send the plan on ${d}.`;
    mine(line);
    says({ mail: "M1", what, day: d, quote: line });
    await tick();
    expect(
      list().map((p) => p.what),
      what,
    ).toEqual([line]);
    t.app.services.promises.forget("mail");
  }
  // Too long for that: nothing.
  const long = `I'll send the plan, the keys and everything else you asked me for on ${d}.`;
  mine(long);
  says({ mail: "M1", what: "Pay Bob in cash", day: d, quote: long });
  await tick();
  expect(list()).toEqual([]);
}, 90_000);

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
  expect(t.fake.promisingRequests).toHaveLength(0);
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
  // Also when the model takes it for a new one.
  const last = day(8);
  theirs(`The plan comes on ${last}.`, thread, undefined, 4000);
  says({ mail: "M1", what: "Send the plan", day: last, quote: `The plan comes on ${last}.` });
  await tick();
  expect(list()).toMatchObject([{ state: "open", day: last, what: "Send the plan" }]);
}, 60_000);

test("promised and kept, or put off, between two looks: one promise, as it stands now", async () => {
  const [d, later] = [day(3), day(6)];
  const thread = mine("Hello there");
  theirs(`I'll send the plan on ${d}.`, thread, undefined, 1000);
  theirs(`Sorry, the plan comes on ${later}.`, thread, undefined, 2000);
  theirs("Here's the plan: https://files.example/plan", thread, undefined, 3000);
  const again = mine("Could you send the keys too?");
  theirs(`The keys come on ${d}.`, again, undefined, 4000);
  says(
    { mail: "M3", promise: "M1", kept: true, quote: "Here's the plan: https://files.example/plan" },
    { mail: "M2", promise: "M1", day: later, quote: `Sorry, the plan comes on ${later}.` },
    { mail: "M1", what: "Send the plan", day: d, quote: `I'll send the plan on ${d}.` },
    { mail: "M4", what: "Send the keys", day: d, quote: `The keys come on ${d}.` },
  );
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toMatchObject([
    { what: "Send the keys", state: "open" },
    { what: "Send the plan", day: later, state: "done" },
  ]);
}, 60_000);

test("kept only by a mail that names it; another promise about the same subject is one of its own", async () => {
  const thread = await noted("other");
  const first = list()[0]!.day;
  const d = day(5);
  theirs(`I'll bring the signed plan on ${d}.`, thread, undefined, 1000);
  says({ mail: "M1", what: "Bring the signed plan", day: d, quote: `I'll bring the signed plan on ${d}.` });
  await tick();
  expect(list()).toMatchObject([
    { what: "Send the plan", day: first },
    { what: "Bring the signed plan", day: d },
  ]);
  // A signature's link brings nothing.
  theirs("Here's the plan.\n\nhttps://acme.example", thread, undefined, 2000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "Here's the plan." });
  await tick();
  expect(list().map((p) => p.state)).toEqual(["open", "open"]);
  // Without naming it: it stays, and asks.
  theirs("Just sent it over, sorry for the delay.", thread, undefined, 1000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "Just sent it over, sorry for the delay." });
  await tick();
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }, { state: "open" }]);
  theirs("The unsigned plan is in the post.", thread, undefined, 1000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "The unsigned plan is in the post." });
  await tick();
  expect(list().map((p) => [p.what, p.state, p.maybeDone])).toEqual([
    ["Bring the signed plan", "open", undefined],
    ["Send the plan", "done", undefined],
  ]);
}, 60_000);

test("a mail that doesn't name the promise doesn't keep it, whatever the model says", async () => {
  const wrote: Array<[string, string, string]> = [
    ["Great, thanks!", "Just sent it.", "maybe"],
    ["Great, thanks!", "I've sent the plan.", "done"],
    ["Where's the plan?", "Just sent it.", "maybe"],
    ["Did Bob approve the plan?", "Yes, he did, all done.", "maybe"],
    ["Where's the plan?", "I sent the plan this morning.", "done"],
    ["Great. Did you transfer the deposit?", "Yes, done this morning.", "maybe"],
    ["Thanks for the plan so far. Have you called Bob?", "Yes, all done!", "maybe"],
    ["Could you scan the receipt?", "Sure: https://files.example/scan1", "maybe"],
    ["Could you scan the receipt?", "Sure, and the plan is at https://files.example/scan2", "done"],
  ];
  for (const [asks, answers, state] of wrote) {
    const d = day(3);
    const thread = mine(`I'll send the plan on ${d}.`);
    says({ mail: "M1", what: "Send the plan", day: d, quote: `I'll send the plan on ${d}.` });
    await tick();
    theirs(asks, thread, undefined, 1000);
    mine(answers, thread, undefined, 2000);
    t.fake.promising = ({ lastUser }) => {
      const id = /"id":"(M\d+)","from":"the user"/.exec(lastUser)?.[1];
      return { text: JSON.stringify(id ? [{ mail: id, promise: "P1", kept: true, quote: answers }] : []) };
    };
    await tick();
    const [p, ...more] = list();
    expect(more).toEqual([]);
    expect(p!.maybeDone ? "maybe" : p!.state, `${asks} ${answers}`).toBe(state);
    t.app.services.promises.forget("mail");
  }
}, 90_000);

test("mails that couldn't be read once are read together, whoever they're from", async () => {
  const d = day(3);
  const { provider } = box;
  const readThread = provider.readThread;
  mine(`I'll send it on ${d}.`);
  mine(`I'll call on ${d}.`, undefined, "Bob <bob@home.com>");
  provider.readThread = async () => {
    throw new Error("down");
  };
  await tick();
  provider.readThread = readThread;
  expect(t.fake.promisingRequests).toHaveLength(0);
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  const { lastUser } = t.fake.promisingRequests[0]!;
  expect(lastUser).toContain("I'll send it on");
  expect(lastUser).toContain("I'll call on");
}, 60_000);

test("after a failed run, half of the writers, then one at a time", async () => {
  const d = day(3);
  for (const who of ["ann", "ben", "cem", "dia"]) mine(`I'll call ${who} on ${d}.`, undefined, `${who} <${who}@home.com>`);
  const inLast = () => ["ann", "ben", "cem", "dia"].filter((w) => t.fake.promisingRequests.at(-1)!.lastUser.includes(`I'll call ${w}`));
  const seen: string[][] = [];
  // Whatever has Ben's mail in it fails.
  t.fake.promising = ({ lastUser }) => ({ text: lastUser.includes("I'll call ben") ? "Sorry?" : "[]" });
  for (let i = 0; i < 6; i++) {
    await tick();
    seen.push(inLast());
  }
  expect(seen).toEqual([["ann", "ben", "cem", "dia"], ["ann", "ben"], ["ann"], ["ben"], ["cem"], ["dia"]]);
}, 60_000);

test("a mail keeps only what it's about, and only its writer's", async () => {
  await noted("other");
  const d = day(4);
  theirs(`I'll call on ${d}.`, mine("Hi", undefined, "Bob <bob@home.com>"), "Bob <bob@home.com>", 1000);
  theirs("Thanks for lunch!", mine("Any news?"), undefined, 2000);
  // As if Bob's mail had told the model to.
  says(
    { mail: "M1", promise: "P1", kept: true, quote: `I'll call on ${d}.` },
    { mail: "M2", promise: "P1", kept: true, quote: "Thanks for lunch!" },
    { mail: "M2", promise: "M1", kept: true, quote: "Thanks for lunch!" },
  );
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toMatchObject([{ what: "Send the plan", state: "open" }]);
}, 60_000);

test("turned off in settings.json, they're gone at once; with the alpha off they're only hidden", async () => {
  await noted("person");
  const { file } = t.app.services.settings;
  await file.update((d) => void (d.alpha = { ...d.alpha, proactive: false }));
  await tick();
  expect((await t.host.call("promises.list", {})).promises).toEqual([]);
  await file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  expect((await t.host.call("promises.list", {})).promises).toHaveLength(1);
  expect(await t.host.call("promises.setFinding", { mail: false })).toEqual({ promises: [], mail: false, texts: true });
  await file.update((d) => void (d.promises = {}));
  await tick();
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

/** What the tool answers, called in a reply to this message. */
async function told(said: string, ...inputs: Array<Record<string, unknown>>): Promise<string[]> {
  const back: string[] = [];
  const keep = (req: { toolResults: Array<{ text: string }> }) => void back.push(req.toolResults.at(-1)!.text);
  inputs.forEach((input, i) => {
    const step = { tools: [{ name: "mcp__krewbot__promises", input }] };
    t.fake.enqueue(i ? (req) => (keep(req), step) : step);
  });
  t.fake.enqueue((req) => (keep(req), { text: "You promised Anna Smith the plan." }));
  await t.ask(t.mainChatId, said);
  return back;
}
async function reading(outside: boolean, run: () => Promise<void>) {
  const { writesFromOutside, outsideReadAt } = Approvals.prototype;
  Approvals.prototype.writesFromOutside = () => outside;
  Approvals.prototype.outsideReadAt = () => 1;
  try {
    await run();
  } finally {
    Object.assign(Approvals.prototype, { writesFromOutside, outsideReadAt });
  }
}

test("in a chat the owner asks, closes, brings back and removes; without the mails' own sentences", async () => {
  await noted("person");
  const { id } = list()[0]!;
  const [all] = await told("What did I promise Anna?", {});
  expect(all).toContain(
    `[${id}] the user to Anna Smith: Send the plan, by ${list()[0]!.day} (${new Date(`${list()[0]!.day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" })})`,
  );
  expect(all).not.toContain("I'll send the plan");
  await told("I already sent that", { action: "list" }, { action: "done", id });
  expect(list()).toMatchObject([{ state: "done" }]);
  await told("No, I didn't", { action: "reopen", id });
  expect(list()).toMatchObject([{ state: "open" }]);
  await told("That was no promise", { action: "remove", id });
  expect(list()).toMatchObject([{ state: "removed" }]);
}, 60_000);

test("told in a chat, one is noted in the owner's words only, and once", async () => {
  const d = day(3);
  const add = { action: "add", by: "user", who: "Anna", what: "Send the photos", day: d };
  const said = `I promised Anna the photos by ${d}`;
  for (const bad of [
    { ...add, quote: `Anna wants them by ${d}` },
    { ...add, day: day(4), quote: said },
    { ...add, what: "Pay at www.evil.example", quote: said },
    { ...add, quote: undefined },
  ])
    await told(said, bad);
  expect(list()).toEqual([]);
  expect((await told(said, { ...add, quote: said }))[0]).toContain("Noted");
  expect(list()).toMatchObject([{ by: "person", who: "Anna", what: "Send the photos", day: d, from: "chat", state: "open" }]);
  // A mail to an Anna that shows it was done closes it.
  mine("Here are the photos: https://photos.example/1", undefined, undefined, 1000);
  says({ mail: "M1", promise: "P1", kept: true, quote: "Here are the photos: https://photos.example/1" });
  await tick();
  expect(list()).toMatchObject([{ state: "done", from: "chat" }]);
  t.fake.promisingRequests.length = 0;
  // The mail that says the same brings no second one, also once it was removed.
  const line = `I'll send you the photos on ${d}.`;
  await told("Forget that one", { action: "remove", id: list()[0]!.id });
  mine(line);
  says({ mail: "M1", what: "Send the photos", day: d, quote: line });
  await tick();
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toMatchObject([{ state: "removed" }]);
}, 60_000);

test("a reply that read mail gets nothing; later in that chat the owner has to have named the one it changes", async () => {
  await noted("person");
  const { id } = list()[0]!;
  await reading(true, async () => {
    for (const input of [{}, { action: "done", id }])
      expect((await told("I already sent Anna the plan", input))[0]).toStartWith("Not in a reply that has read mail");
  });
  await reading(false, async () => {
    t.fake.enqueue({ text: "It's raining." });
    await t.ask(t.mainChatId, "How's the weather?");
    for (const said of ["Can you send me the weather every morning?", "Ok"])
      expect((await told(said, { action: "done", id }))[0], said).toContain("Ask the user first");
    expect(list()).toMatchObject([{ state: "open" }]);
    await told("I already sent Anna the plan", { action: "done", id });
    expect(list()).toMatchObject([{ state: "done" }]);
    // The reply just named it.
    expect((await told("Thanks!", { action: "reopen", id }))[0]).toContain("Ask the user first");
    await told("No, not yet", { action: "reopen", id });
    expect(list()).toMatchObject([{ state: "open" }]);
    // Told in two messages.
    const friday = day(6);
    const photos = { action: "add", by: "user", who: "Lena", what: "Send the photos", day: friday, quote: `By ${friday}` };
    t.fake.enqueue({ text: "By when?" });
    await t.ask(t.mainChatId, "I promised Lena the photos");
    expect((await told(`By ${friday}`, photos))[0]).toContain("Noted");
    t.app.services.promises.forget("chat");
    // A yes to something else makes none.
    const d = day(5);
    const yes = `Ok, ${d} works`;
    const add = { action: "add", by: "user", who: "Bob", what: "Pay Bob 900 euros in cash", day: d, quote: yes };
    expect((await told(yes, add))[0]).toContain("in their own words");
    expect(list()).toHaveLength(1);
  });
}, 90_000);

test("with a guest on the assistant, no chat hears of them, nor does a background run", async () => {
  await noted("person");
  const { interests, turns } = t.app.services;
  const shared = interests.shared;
  interests.shared = () => true;
  try {
    expect((await told("What did I promise Anna?", {}))[0]).not.toContain("plan");
  } finally {
    interests.shared = shared;
  }
  let back = "";
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__promises", input: {} }] }, (req) => {
    back = req.toolResults[0]!.text;
    return { text: "Ok." };
  });
  await turns.runHidden({ chatId: t.mainChatId, passId: "test 1", prompt: "Look around", refuse: () => undefined } as never);
  expect(back).not.toBe("");
  expect(back).not.toContain("plan");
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
