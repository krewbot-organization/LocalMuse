// Promises in the person's texts (promises/texts.ts). Real server and engine; the Mac's answers and the model's words are
// scripted, and every text is made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { criticalChanges, forbiddenChanges } from "../../src/security/critical.ts";
import { applyChange, undoChange } from "../../src/settings/agent-settings.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MON = localToInstant("2027-01-04T07:05", tz);
let now = MON;
let mornings = 0;
let t: TestServer;
const s = () => t.app.services;
const ANNA = "iMessage;-;+15550100";
/** As the Mac is asked about it: whatever service a text comes over. */
const ANNA_ID = "+15550100";
const GROUP = "iMessage;+;chat12";

interface Text {
  guid: string;
  text: string;
  fromMe: boolean;
  name?: string;
  from?: string;
  hit: boolean;
  at: string;
  attachments?: Array<{ name: string }>;
}
let n = 0;
const text = (body: string, o: Partial<Text> = {}): Text => ({ guid: `g${++n}`, text: body, fromMe: false, name: "Anna", from: "+15550100", hit: true, at: new Date(now - 60_000).toISOString(), ...o }); // prettier-ignore
const mine = (body: string, o: Partial<Text> = {}) => text(body, { fromMe: true, name: undefined, from: undefined, ...o });
const chat = (messages: Text[], o: Record<string, unknown> = {}) => ({ chat: ANNA, group: false, name: "Anna Smith", members: 1, written: true, messages, ...o }); // prettier-ignore
/** What the Mac has next; each call takes one, then there's nothing new. */
let waiting: Array<{ hits: unknown[]; more?: boolean } | "fails" | "nonsense"> = [];
let calls: Array<Record<string, unknown>> = [];
let cursor = 0;
/** Runs while the Mac looks. */
let meanwhile: (() => void) | undefined;

/** The Mac's side of a call. */
const sendToMac: Parameters<MacBridge["register"]>[2] = (e) => {
  const event = e as unknown as { type: string; callId: string; args: Record<string, unknown> };
  if (event.type !== "mac.call") return;
  calls.push(event.args);
  const next = waiting.shift() ?? { hits: [] };
  meanwhile?.();
  const answer = next === "fails" ? { text: "busy", isError: true } : { text: next === "nonsense" ? "{" : JSON.stringify({ cursor: `c${++cursor}`, more: false, contacts: true, ...next }) }; // prettier-ignore
  queueMicrotask(() => s().mac.result("fake", event.callId, answer));
};

beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  await s().settings.file.update((d) => void (d.user = { ...d.user, name: "max weber" }));
  const { mac } = s();
  mac.register("fake", ["mac_messages_since"], sendToMac);
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(async () => {
  // Each test has a morning of its own, or one would run past midnight.
  now = MON + ++mornings * 86_400_000;
  t.fake.reset();
  s().promises.forget("text");
  s().db.query("DELETE FROM kv WHERE key IN ('promises.texts', 'training.askedAt')").run();
  waiting = [];
  meanwhile = undefined;
  // The first call only says where to start.
  await look();
  calls = [];
});

const look = async (...answers: typeof waiting) => {
  waiting.push(...answers);
  now += 2 * 3_600_000;
  await s().promiseTexts.look();
};
const day = (ahead: number) => new Date(now + ahead * 86_400_000).toLocaleDateString("en-CA", { timeZone: tz });
const finds = (...found: Array<Record<string, unknown>>) => (t.fake.promising = () => ({ text: JSON.stringify(found) }));
const list = () => s().promises.list();

test("what the person and the other one promise is noted; the first look only says where to start", async () => {
  const theirs = `I'll send you the photos on ${day(2)}`;
  const own = `I'll bring the ladder on ${day(3)}`;
  finds(
    { mail: "M1", what: "Send the photos", day: day(2), quote: theirs },
    { mail: "M2", what: "Bring the ladder", day: day(3), quote: own },
  );
  await look({
    hits: [
      chat([
        text("the third before", { hit: false }),
        text("hi", { hit: false }),
        text("how was it?", { hit: false }),
        text(theirs),
        mine(own),
      ]),
    ],
  });
  expect(list()).toMatchObject([
    { by: "other", who: "Anna", what: "Send the photos", day: day(2), from: "text", state: "open" },
    { by: "person", who: "Anna Smith", what: "Bring the ladder", day: day(3), from: "text" },
  ]);
  const request = JSON.stringify(t.fake.promisingRequests.at(-1)!.body);
  expect(request).toContain("These text messages may have promises in them");
  expect(request).toContain("Anna: how was it?");
  // Two before and after, not the whole piece.
  expect(request).not.toContain("the third before");
  expect(calls[0]).toMatchObject({ cursor: expect.any(String), since: expect.any(String), limit: 30 });
  // The next one goes on from there, and names the chats with an open promise.
  await look();
  expect(calls[1]!.cursor).not.toBe(calls[0]!.cursor);
  expect(calls[1]!.chats).toEqual([ANNA_ID]);
}, 60_000);

test("nothing of the neighbours, a stranger, or a group that doesn't name the person", async () => {
  const line = `I'll pay you back on ${day(2)}`;
  finds({ mail: "M1", what: "Pay you back", day: day(2), quote: line });
  await look({ hits: [chat([text(line, { hit: false }), text("see you tomorrow")])] });
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toEqual([]);
  await look({ hits: [chat([text(line)], { written: false })] });
  await look({ hits: [chat([text(line)], { chat: GROUP, group: true, name: "Trip" })] });
  // No model for either.
  expect(t.fake.promisingRequests).toHaveLength(1);
  // The person's own, to a group, counts.
  await look({ hits: [chat([mine(line)], { chat: GROUP, group: true, name: "Trip" })] });
  expect(list()).toMatchObject([{ by: "person", who: "Trip" }]);
}, 60_000);

test("words alone only ask whether it's done; a file with them closes it, a question does nothing", async () => {
  const line = `I'll send you the photos on ${day(3)}`;
  finds({ mail: "M1", what: "Send the photos", day: day(3), quote: line });
  await look({ hits: [chat([text(line)])] });
  const says = (quote: string) => finds({ mail: "M1", what: "Send the photos", quote, promise: "P1", kept: true });
  says("do you still want the photos?");
  await look({ hits: [chat([text("do you still want the photos?")])] });
  expect(list()[0]).not.toHaveProperty("maybeDone");
  says("the photos are in your inbox");
  await look({ hits: [chat([text("the photos are in your inbox")])] });
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }]);
  // Put off: no question any more. Then over SMS, which is the same person, with the pictures.
  const later = `the photos come on ${day(3)}`;
  finds({ mail: "M1", what: "Send the photos", day: day(3), quote: later, promise: "P1" });
  await look({ hits: [chat([text(later)])] });
  expect(list()[0]).not.toHaveProperty("maybeDone");
  says("");
  await look({ hits: [chat([text("", { attachments: [{ name: "IMG_1.heic" }] })], { chat: "SMS;-;+15550100" })] });
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }]);
  // A question with a picture doesn't close it.
  says("do you still want the photos?");
  await look({ hits: [chat([text("do you still want the photos?", { attachments: [{ name: "cat.gif" }] })])] });
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }]);
  says("the photos!");
  await look({ hits: [chat([text("the photos!", { attachments: [{ name: "IMG_1.heic" }] })])] });
  expect(list()).toMatchObject([{ state: "done", keptQuote: "the photos!" }]);
}, 60_000);

test("a question mark in a link is no question", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
  await look({ hits: [chat([text(line)])] });
  const link = "the photos: https://photos.example.com/a/b?usp=sharing";
  finds({ mail: "M1", what: "Send the photos", quote: link, promise: "P1", kept: true });
  // One after the link is.
  const asks = "are these the photos https://photos.example.com/a/b?";
  finds({ mail: "M1", what: "Send the photos", quote: asks, promise: "P1", kept: true });
  await look({ hits: [chat([text(asks)])] });
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }]);
  finds({ mail: "M1", what: "Send the photos", quote: link, promise: "P1", kept: true });
  await look({ hits: [chat([text(link)])] });
  expect(list()).toMatchObject([{ state: "done" }]);
}, 60_000);

test("in a group each one is somebody of their own, and the group's name is nobody's", async () => {
  const group = (m: Text, name = "Trip") => ({ hits: [chat([m], { chat: GROUP, group: true, name })] });
  const bob = { name: "Bob", from: "+15550101" };
  const carl = { name: "Carl", from: "+15550102", attachments: [{ name: "cake.jpg" }] };
  const line = `Max, I'll bring the cake on ${day(3)}`;
  finds({ mail: "M1", what: "bring the cake", day: day(3), quote: line });
  // A word, not the name.
  await look(group(text(line.replace("Max", "the max"), bob)));
  expect(t.fake.promisingRequests).toHaveLength(0);
  await look(group(text(line, bob)));
  expect(list()).toMatchObject([{ by: "other", who: "Bob", what: "bring the cake", day: day(3) }]);
  await look();
  expect(calls.at(-1)!.chats).toEqual(["chat12"]);
  // Carl neither closes it nor moves it, not even in a group he named after Bob.
  const [was] = list();
  const done = "Max, the cake is here";
  finds({ mail: "M1", what: "bring the cake", quote: done, promise: "P1", kept: true });
  await look(group(text(done, carl), "Bob"));
  const his = `Max, I'll bring the cake on ${day(5)}`;
  finds({ mail: "M1", what: "bring the cake", day: day(5), quote: his });
  await look(group(text(his, carl), "Bob"));
  expect(list().find((p) => p.who === "Bob")).toEqual(was!);
  expect(list().map((p) => p.who).sort()).toEqual(["Bob", "Carl"]); // prettier-ignore
  // Bob does.
  finds({ mail: "M1", what: "bring the cake", quote: done, promise: "P1", kept: true });
  await look(group(text(done, { ...carl, ...bob })));
  expect(list().find((p) => p.who === "Bob")).toMatchObject({ state: "done" });
}, 60_000);

test("a group called like somebody doesn't move what was told in a chat about them", async () => {
  const { promises } = s();
  promises.add({ by: "person", who: "Anna", address: "", what: "bring the ladder", day: day(2), quote: "", writtenAt: now - 3_600_000, from: "chat", sourceRef: "", mailId: "" }); // prettier-ignore
  const line = `I'll bring the ladder on ${day(4)}`;
  finds({ mail: "M1", what: "bring the ladder", day: day(4), quote: line });
  await look({ hits: [chat([mine(line)], { chat: GROUP, group: true, name: "Anna" })] });
  expect(list().find((p) => p.from === "chat")).toMatchObject({ day: day(2) });
  promises.forget("chat");
}, 60_000);

test("the same texts are read again after a run that failed, three times at most, and never twice after one that worked", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  const same = chat([text(line)]);
  t.fake.promising = () => ({ text: "Sorry?" });
  for (let i = 0; i < 3; i++) await look({ hits: [same] });
  expect(new Set(calls.map((c) => c.cursor)).size).toBe(1);
  await look();
  expect(calls[3]!.cursor).not.toBe(calls[2]!.cursor);
  // Another Mac looks by date and sends what was read.
  finds();
  const other = chat([text(line)]);
  await look({ hits: [other] });
  const runs = t.fake.promisingRequests.length;
  await look({ hits: [other] });
  expect(t.fake.promisingRequests).toHaveLength(runs);
  for (const bad of ["fails", "nonsense"] as const) {
    const { cursor: was } = calls.at(-1)!;
    await look(bad);
    await look();
    expect(calls.at(-1)!.cursor, bad).not.toBe(was);
    expect(calls.at(-1)!.cursor, bad).toBe(calls.at(-2)!.cursor);
  }
}, 60_000);

test("one text that spoils the answer is found in a few runs and passed over, and all others are read", async () => {
  for (const bad of [0, 7, 29]) {
    now = MON + ++mornings * 86_400_000;
    s().db.query("DELETE FROM kv WHERE key = 'promises.texts'").run();
    await look();
    t.fake.promisingRequests.length = 0;
    calls = [];
    const said = Array.from({ length: 30 }, (_, i) => chat([text(`I'll send you part ${i} on ${day(4)}`)], { chat: `iMessage;-;+1555020${i}` })); // prettier-ignore
    t.fake.promising = (body: unknown) => ({ text: JSON.stringify(body).includes(`part ${bad} on`) ? "Sorry?" : "[]" });
    const read = new Set<number>();
    while (new Set(calls.map((c) => c.cursor)).size < 2) {
      if (calls.length % 8 === 7) now += 14 * 3_600_000;
      await look({ hits: said });
      const asked = [...JSON.stringify(t.fake.promisingRequests.at(-1)!.body).matchAll(/part (\d+) on/g)].map((x) => Number(x[1]));
      if (!asked.includes(bad)) for (const a of asked) read.add(a);
    }
    expect(t.fake.promisingRequests.length, `${bad}`).toBeLessThanOrEqual(13);
    expect(read.size, `${bad}`).toBe(29);
  }
}, 60_000);

test("after a model that was away for five runs, all are read within two days at four looks a day", async () => {
  const said = Array.from({ length: 30 }, (_, i) => chat([text(`I'll send you part ${i} on ${day(4)}`)], { chat: `iMessage;-;+1555020${i}` })); // prettier-ignore
  const read = new Set<number>();
  let runs = 0;
  // Away for five runs, then once more a little later: no text has anything to do with it.
  t.fake.promising = () => ({ text: ++runs <= 5 || runs === 9 ? "Sorry?" : "[]" });
  while (new Set(calls.map((c) => c.cursor)).size < 2) {
    if (calls.length % 4 === 3) now += 16 * 3_600_000;
    await look({ hits: said });
    if (runs > 5 && runs !== 9)
      for (const x of JSON.stringify(t.fake.promisingRequests.at(-1)!.body).matchAll(/part (\d+) on/g)) read.add(Number(x[1]));
    expect(runs).toBeLessThan(20);
  }
  expect(read.size).toBe(30);
}, 60_000);

test("only the text whose run was cut off is passed over, though an older one has come in between", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  const { promises } = s();
  const { add } = promises;
  promises.add = () => {
    throw new Error("broken");
  };
  finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
  const breaks = text(line);
  for (let i = 0; i < 3; i++) await look({ hits: [chat([breaks])] });
  promises.add = add;
  const older = `I'll send you the keys on ${day(2)}`;
  finds({ mail: "M1", what: "Send the keys", day: day(2), quote: older });
  const hits = [chat([text(older, { at: new Date(now - 20 * 3_600_000).toISOString() }), breaks])];
  await look({ hits }, { hits });
  expect(list()).toMatchObject([{ what: "Send the keys" }]);
  expect(JSON.stringify(t.fake.promisingRequests.at(-1)!.body)).not.toMatch(/"id\W+M2/);
}, 60_000);

test("turned off and on, or a guest, before the Mac is asked", async () => {
  const { modelCatalog, promiseTexts, interests, settings } = s();
  const { list: models } = modelCatalog;
  const { shared } = interests;
  const { model } = settings;
  const { fetchedEntry } = modelCatalog;
  let fetched = false;
  modelCatalog.fetchedEntry = (_, id) => (fetched && id === "x/y" ? { id, name: id, free: false } : undefined);
  Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...model, provider: "openrouter", model: "x/y:nitro", fastModel: "x/y:nitro" }) }); // prettier-ignore
  modelCatalog.list = () => ((fetched = true), (interests.shared = () => true), Promise.resolve([]));
  await look();
  expect(calls).toEqual([]);
  interests.shared = shared;
  modelCatalog.list = () => Promise.resolve([]);
  // The same model by another route, paid: asked.
  await promiseTexts.look();
  expect(calls).toHaveLength(1);
  Object.assign(modelCatalog, { list: models, fetchedEntry });
  delete (settings as unknown as Record<string, unknown>).model;
}, 60_000);

test("more than one call when there's more, and the time of the last full look stays until there isn't", async () => {
  finds();
  await look({ hits: [], more: true }, { hits: [], more: true }, { hits: [], more: true });
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map((c) => c.cursor)).size).toBe(3);
  expect(new Set(calls.map((c) => c.since)).size).toBe(1);
  await look();
  await look();
  expect(calls[3]!.since).toBe(calls[0]!.since);
  expect(calls[4]!.since).not.toBe(calls[0]!.since);
}, 60_000);

test("turned off and on while the Mac looks or the model reads: nothing of it is used, and it starts from then", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  const { promiseTexts, interests, settings } = s();
  finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
  meanwhile = () => promiseTexts.clear();
  await look({ hits: [chat([text(line)])] });
  expect(t.fake.promisingRequests).toHaveLength(0);
  meanwhile = undefined;
  await look();
  expect(calls.at(-1)).not.toHaveProperty("cursor");
  // A guest joins, or the model is another one, while the Mac looks.
  const { shared } = interests;
  meanwhile = () => (interests.shared = () => true);
  await look({ hits: [chat([text(line)])] });
  interests.shared = shared;
  const { model } = settings;
  meanwhile = () => Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...model, provider: "google" }) });
  const { turns } = s();
  const { runHidden } = turns;
  let ran = 0;
  turns.runHidden = (x) => (ran++, runHidden.call(turns, x));
  await look({ hits: [chat([text(line)])] });
  turns.runHidden = runHidden;
  expect(ran).toBe(0);
  delete (settings as unknown as Record<string, unknown>).model;
  meanwhile = undefined;
  expect(t.fake.promisingRequests).toHaveLength(0);
  // And while the model reads.
  const before = calls.length;
  t.fake.promising = () => {
    interests.shared = () => true;
    return { text: JSON.stringify([{ mail: "M1", what: "Send the photos", day: day(2), quote: line }]) };
  };
  await look({ hits: [chat([text(line)])] });
  interests.shared = shared;
  expect(t.fake.promisingRequests).toHaveLength(1);
  expect(list()).toEqual([]);
  // Off and on again by the time it answers.
  t.fake.promising = () => {
    promiseTexts.clear();
    return { text: JSON.stringify([{ mail: "M1", what: "Send the photos", day: day(2), quote: line }]) };
  };
  await look();
  await look({ hits: [chat([text(line)])] });
  expect(t.fake.promisingRequests).toHaveLength(2);
  expect(list()).toEqual([]);
  finds();
  await look();
  expect(calls.length).toBeGreaterThan(before);
  expect(calls.at(-1)).not.toHaveProperty("cursor");
}, 60_000);

test("eight runs a day at most, also when it's turned off and on, and one that was cut off counts", async () => {
  const start = now;
  const { promises, promiseTexts } = s();
  finds();
  const one = async () => {
    waiting.push({ hits: [chat([text(`I'll send it on ${day(2)}`)])] });
    await promiseTexts.look();
  };
  // Something breaks after the model has read: the run counts.
  const { add } = promises;
  promises.add = () => {
    throw new Error("broken");
  };
  const line = `I'll send you the photos on ${day(2)}`;
  finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
  const same = { hits: [chat([text(line)])] };
  for (let i = 0; i < 3; i++) {
    waiting.push(same);
    await promiseTexts.look();
  }
  const { failed, runs } = JSON.parse((s().db.query("SELECT value FROM kv WHERE key = 'promises.texts'").get() as { value: string }).value); // prettier-ignore
  expect({ failed, runs }).toEqual({ failed: 3, runs: 3 });
  // It isn't tried for ever: the fourth look passes it over without a run.
  waiting.push(same);
  await promiseTexts.look();
  expect(t.fake.promisingRequests).toHaveLength(3);
  promises.add = add;
  finds();
  for (let i = 0; i < 2; i++) await one();
  promiseTexts.clear();
  // Where to start from, then the rest of the day's runs.
  await promiseTexts.look();
  for (let i = 0; i < 6; i++) await one();
  expect(now).toBe(start);
  expect(t.fake.promisingRequests).toHaveLength(8);
}, 60_000);

test("with guests, turned off, or with a model that may train on them, the Mac isn't even asked", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  const note = async () => {
    finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
    await look({ hits: [] });
    await look({ hits: [chat([text(line)])] });
    expect(list()).toHaveLength(1);
    calls = [];
  };
  await note();
  const { interests, settings } = s();
  const { shared } = interests;
  interests.shared = () => true;
  try {
    await look();
    expect(calls).toEqual([]);
    // What was noted goes too.
    expect(list()).toEqual([]);
  } finally {
    interests.shared = shared;
  }
  await note();
  await settings.file.update((d) => void (d.promises = { ...d.promises, texts: false }));
  expect(list()).toEqual([]);
  await look();
  expect(calls).toEqual([]);
  await settings.file.update((d) => void (d.promises = { ...d.promises, texts: true }));

  const { model } = settings;
  const { modelCatalog } = s();
  const { list: models, fetchedEntry } = modelCatalog;
  modelCatalog.list = () => Promise.resolve([]);
  modelCatalog.fetchedEntry = (_, id) => (id === "x/preview" ? { id, name: id, free: true } : undefined);
  for (const [provider, name] of [
    ["opencode-free", "big-pickle"],
    ["openrouter", "x/y:free"],
    ["openrouter", "x/preview"],
    ["openrouter", "x/unknown"],
    ["google", "gemini"],
  ] as const) {
    // prettier-ignore
    Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...model, provider, model: name, fastModel: name }) });
    try {
      await look();
      expect(calls, provider).toEqual([]);
    } finally {
      delete (settings as unknown as Record<string, unknown>).model;
    }
  }
  Object.assign(modelCatalog, { list: models, fetchedEntry });
  await look();
  expect(calls).toHaveLength(1);
}, 60_000);

test("a Mac that was away at the check-in is asked once when it's back", async () => {
  const { mac } = s();
  const provider = (tools: string[]) => mac.register("fake", tools, sendToMac);
  provider([]);
  await look();
  expect(calls).toEqual([]);
  finds();
  provider(["mac_messages_since"]);
  await Bun.sleep(100);
  expect(calls).toHaveLength(1);
  // Reconnecting again isn't a reason.
  provider(["mac_messages_since"]);
  await Bun.sleep(100);
  expect(calls).toHaveLength(1);
}, 60_000);

test("with the check-in off no text is looked at: not when the Mac is back, nor when the switch for texts is turned on again", async () => {
  const provider = (tools: string[]) => s().mac.register("fake", tools, sendToMac);
  const own = `I'll bring the ladder on ${day(3)}`;
  finds({ mail: "M1", what: "Bring the ladder", day: day(3), quote: own });
  await look({ hits: [chat([mine(own)])] });
  expect(list()).toHaveLength(1);
  provider([]);
  await look();
  calls = [];
  await t.host.call("settings.setCheckIn", { enabled: false });
  try {
    provider(["mac_messages_since"]);
    await Bun.sleep(100);
    expect(calls).toEqual([]);
    // What was noted before stays.
    expect(list()).toHaveLength(1);
    await t.host.call("promises.setFinding", { texts: false });
    await t.host.call("promises.setFinding", { texts: true });
    await Bun.sleep(100);
    expect(calls).toEqual([]);
  } finally {
    await t.host.call("settings.setCheckIn", { enabled: true });
  }
  await look();
  expect(calls).toHaveLength(1);
}, 60_000);

test("the apps' switch: each is set alone, and it isn't there while others use the assistant", async () => {
  expect(await t.host.call("promises.setFinding", { texts: false })).toMatchObject({ mail: true, texts: false });
  expect(await t.host.call("promises.setFinding", { mail: false })).toMatchObject({ mail: false, texts: false });
  expect(await t.host.call("promises.setFinding", { mail: true, texts: true })).toMatchObject({ mail: true, texts: true });
  const { interests } = s();
  const { shared } = interests;
  interests.shared = () => true;
  try {
    expect(await t.host.call("promises.finding", {})).not.toHaveProperty("texts");
  } finally {
    interests.shared = shared;
  }
}, 60_000);

const withModel = async (provider: string, model: string, run: () => Promise<void>) => {
  const { settings, modelCatalog } = s();
  const { model: now } = settings;
  const { list: models } = modelCatalog;
  modelCatalog.list = () => Promise.resolve([]);
  Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...now, provider, model, fastModel: model }) });
  try {
    await run();
  } finally {
    delete (settings as unknown as Record<string, unknown>).model;
    modelCatalog.list = models;
  }
};
const questions = () =>
  s()
    .chats.listMessages(s().chats.mainChatId(), { limit: 200 })
    .messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "card" && p.card === "training" ? [{ id: m.id, ...p }] : [])));
const openQuestions = () => questions().filter((q) => !q.done);

test("a provider that may train on texts: asked once, and only a yes sends any there", async () => {
  const { file } = s().settings;
  const before = questions().length;
  await withModel("opencode-free", "big-pickle", async () => {
    await look();
    await look();
    expect(questions()).toHaveLength(before + 1);
    const [q] = openQuestions();
    expect(q).toMatchObject({ training: { provider: "opencode-free", covers: ["texts"], title: "Find promises in your texts?" } });
    expect(q!.training!.text).toContain("You're using a free model.");
    expect(calls).toEqual([]);
    // Kept off: not asked again, and none go.
    await t.host.call("training.answer", { messageId: q!.id, allow: false });
    expect(questions().at(-1)).toMatchObject({ done: true, declined: true });
    await look();
    expect(questions()).toHaveLength(before + 1);
    expect(calls).toEqual([]);
    expect(file.value.training).toEqual({ "opencode-free": { texts: false } });
    // An answered one can't be answered again.
    await expect(t.host.call("training.answer", { messageId: q!.id, allow: true })).rejects.toThrow("already done");
    // Turned on again by hand: asked again, and a yes starts at once.
    await t.host.call("promises.setFinding", { texts: false });
    await t.host.call("promises.setFinding", { texts: true });
    await Bun.sleep(100);
    const again = openQuestions();
    expect(again).toHaveLength(1);
    expect(calls).toEqual([]);
    await t.host.call("training.answer", { messageId: again[0]!.id, allow: true });
    await Bun.sleep(100);
    expect(calls).toHaveLength(1);
    expect(questions().at(-1)!.declined).toBeUndefined();
    await look();
    expect(openQuestions()).toEqual([]);
  });
  // The yes is for that provider only.
  calls = [];
  await withModel("google", "gemini", async () => {
    await look();
    expect(calls).toEqual([]);
    expect(openQuestions()).toMatchObject([{ training: { provider: "google" } }]);
    expect(openQuestions()[0]!.training!.text).toContain("free tier");
  });
  await file.update((d) => void delete d.training);
}, 60_000);

test("the question goes when it's over: another model, texts off, a guest; without Messages it isn't asked", async () => {
  const { mac, interests, settings } = s();
  const asked = () => withModel("google", "gemini", () => look());
  const aWeek = () => (now += 7 * 86_400_000);
  await asked();
  expect(openQuestions()).toHaveLength(1);
  await look();
  expect(openQuestions()).toEqual([]);
  expect(questions().at(-1)).toMatchObject({ done: true, skipped: true });
  // Nobody answered: back again at most once a week, whichever provider.
  await asked();
  await withModel("opencode-free", "big-pickle", () => look());
  expect(openQuestions()).toEqual([]);
  aWeek();
  await asked();
  expect(openQuestions()).toHaveLength(1);
  // Put while the clock was ahead: that doesn't hold it up.
  await look();
  s()
    .db.query("UPDATE kv SET value = ? WHERE key = 'training.askedAt'")
    .run(String(now + 90 * 86_400_000));
  await asked();
  expect(openQuestions()).toHaveLength(1);
  await settings.file.update((d) => void (d.promises = { ...d.promises, texts: false }));
  expect(openQuestions()).toEqual([]);
  await asked();
  expect(openQuestions()).toEqual([]);
  await settings.file.update((d) => void (d.promises = { ...d.promises, texts: true }));
  await asked();
  expect(openQuestions()).toHaveLength(1);
  // Another such provider: its own question, and the old one goes.
  aWeek();
  await withModel("opencode-free", "big-pickle", () => look());
  expect(openQuestions()).toMatchObject([{ training: { provider: "opencode-free" } }]);
  const { shared } = interests;
  interests.shared = () => true;
  await asked();
  interests.shared = shared;
  expect(openQuestions()).toEqual([]);
  mac.register("fake", [], sendToMac);
  aWeek();
  await asked();
  expect(openQuestions()).toEqual([]);
  mac.register("fake", ["mac_messages_since"], sendToMac);
}, 60_000);

test("free models that say they don't train, and paid ones, are read without a question", async () => {
  const before = questions().length;
  for (const model of ["beam-free", "deepseek-v4.1-flash-free"]) await withModel("opencode-free", model, () => look());
  await withModel("anthropic", "claude", () => look());
  expect(calls).toHaveLength(3);
  expect(questions()).toHaveLength(before);
}, 60_000);

test("the assistant can't say yes itself or take back a no; a guest's Undo can't bring a yes back", async () => {
  const no = { training: { google: { texts: false } } };
  const yes = { training: { google: { texts: true } } };
  expect(forbiddenChanges(no, yes)).toHaveLength(1);
  expect(forbiddenChanges({}, yes)).toHaveLength(1);
  expect(forbiddenChanges(no, {})).toHaveLength(1);
  expect(forbiddenChanges(no, { training: { google: {} } })).toHaveLength(1);
  expect(forbiddenChanges(yes, no)).toEqual([]);
  expect(forbiddenChanges({}, no)).toEqual([]);
  // Turning texts off and on asks again: on is the owner's to allow.
  expect(criticalChanges({ promises: { texts: false } }, { promises: { texts: true } })).toHaveLength(1);
  expect(criticalChanges({ promises: { texts: false } }, {})).toHaveLength(1);
  expect(criticalChanges({}, { promises: { texts: false } })).toEqual([]);
  expect(criticalChanges({}, { promises: { texts: true } })).toEqual([]);

  const { settings, account } = s();
  await settings.file.update((d) => void (d.training = yes.training));
  const card = applyChange(s(), s().chats.mainChatId(), no, true);
  const { roleOf } = account;
  account.roleOf = () => "guest";
  try {
    expect(() => undoChange(s(), card.id, { account: "g", name: "G", isHost: false } as never)).toThrow();
  } finally {
    account.roleOf = roleOf;
  }
  expect(settings.file.value.training).toEqual(no.training);
  await settings.file.update((d) => void delete d.training);
});

test("an OpenRouter model nobody can say anything about isn't read or asked about; one known to be free is asked about", async () => {
  const before = questions().length;
  const { modelCatalog } = s();
  const { fetchedEntry } = modelCatalog;
  modelCatalog.fetchedEntry = () => undefined;
  await withModel("openrouter", "x/y", () => look());
  expect(calls).toEqual([]);
  expect(questions()).toHaveLength(before);
  modelCatalog.fetchedEntry = (_, id) => ({ id, name: id, free: true });
  await withModel("openrouter", "x/y", () => look());
  expect(openQuestions()).toMatchObject([{ training: { provider: "openrouter" } }]);
  expect(calls).toEqual([]);
  // The list can't be had for a moment: the question stays.
  modelCatalog.fetchedEntry = () => undefined;
  await withModel("openrouter", "x/y", () => look());
  expect(openQuestions()).toHaveLength(1);
  modelCatalog.fetchedEntry = fetchedEntry;
  await look();
  expect(openQuestions()).toEqual([]);
}, 60_000);

test("the list says when a look last saw all the texts; nothing while it's off", async () => {
  const at = async () => (await t.host.call("promises.finding", {})).textsLookedAt;
  const first = now;
  expect(await at()).toBe(first);
  // The Mac has more than it gave: not all of them yet.
  const more = { hits: [], more: true };
  await look(more, more, more);
  expect(await at()).toBe(first);
  await look();
  expect(await at()).toBe(now);
  try {
    expect(await t.host.call("promises.setFinding", { texts: false })).not.toHaveProperty("textsLookedAt");
  } finally {
    await t.host.call("promises.setFinding", { texts: true });
  }
}, 60_000);
