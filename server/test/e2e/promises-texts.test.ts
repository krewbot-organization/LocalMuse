// Promises in the person's texts (promises/texts.ts). Real server and engine; the Mac's answers and the model's words are
// scripted, and every text is made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MON = localToInstant("2027-01-04T07:05", tz);
let now = MON;
let t: TestServer;
const s = () => t.app.services;
const ANNA = "iMessage;-;+15550100";
const GROUP = "iMessage;+;chat12";

interface Text {
  guid: string;
  text: string;
  fromMe: boolean;
  name?: string;
  hit: boolean;
  at: string;
}
let n = 0;
const text = (body: string, o: Partial<Text> = {}): Text => ({ guid: `g${++n}`, text: body, fromMe: false, name: "Anna", hit: true, at: new Date(now - 60_000).toISOString(), ...o }); // prettier-ignore
const mine = (body: string, o: Partial<Text> = {}) => text(body, { fromMe: true, name: undefined, ...o });
const chat = (messages: Text[], o: Record<string, unknown> = {}) => ({ chat: ANNA, group: false, name: "Anna Smith", members: 1, written: true, messages, ...o }); // prettier-ignore
/** What the Mac has next; each call takes one, then there's nothing new. */
let waiting: Array<{ hits: unknown[]; more?: boolean } | "fails" | "nonsense"> = [];
let calls: Array<Record<string, unknown>> = [];
let cursor = 0;

/** The Mac's side of a call. */
const sendToMac: Parameters<MacBridge["register"]>[2] = (e) => {
  const event = e as unknown as { type: string; callId: string; args: Record<string, unknown> };
  if (event.type !== "mac.call") return;
  calls.push(event.args);
  const next = waiting.shift() ?? { hits: [] };
  const answer = next === "fails" ? { text: "busy", isError: true } : { text: next === "nonsense" ? "{" : JSON.stringify({ cursor: `c${++cursor}`, more: false, contacts: true, ...next }) }; // prettier-ignore
  queueMicrotask(() => s().mac.result("fake", event.callId, answer));
};

beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  await t.host.call("promises.list", {});
  const { mac } = s();
  mac.register("fake", ["mac_messages_since"], sendToMac);
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(async () => {
  now += 86_400_000;
  t.fake.reset();
  s().promises.forget("text");
  s().db.query("DELETE FROM kv WHERE key = 'promises.texts'").run();
  waiting = [];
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
  await look({ hits: [chat([text("how was it?", { hit: false }), text(theirs), mine(own)])] });
  expect(list()).toMatchObject([
    { by: "other", who: "Anna", what: "Send the photos", day: day(2), from: "text", state: "open" },
    { by: "person", who: "Anna Smith", what: "Bring the ladder", day: day(3), from: "text" },
  ]);
  const request = JSON.stringify(t.fake.promisingRequests.at(-1)!.body);
  expect(request).toContain("These text messages may have promises in them");
  expect(request).toContain("Anna: how was it?");
  expect(calls[0]).toMatchObject({ cursor: expect.any(String), since: expect.any(String), limit: 30 });
  // The next one goes on from there, and names the chats with an open promise.
  await look();
  expect(calls[1]!.cursor).not.toBe(calls[0]!.cursor);
  expect(calls[1]!.chats).toEqual([ANNA]);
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

test("a later text that names it keeps it; one that doesn't leaves it open", async () => {
  const line = `I'll send you the photos on ${day(2)}`;
  finds({ mail: "M1", what: "Send the photos", day: day(2), quote: line });
  await look({ hits: [chat([text(line)])] });
  finds({ mail: "M1", what: "Send the photos", quote: "all done", promise: "P1", kept: true });
  await look({ hits: [chat([text("all done")])] });
  expect(list()).toMatchObject([{ state: "open", maybeDone: true }]);
  finds({ mail: "M1", what: "Send the photos", quote: "the photos are in your inbox", promise: "P1", kept: true });
  await look({ hits: [chat([text("the photos are in your inbox")])] });
  expect(list()).toMatchObject([{ state: "done", keptQuote: "the photos are in your inbox" }]);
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

test("eight runs a day at most", async () => {
  const start = now;
  for (let i = 0; i < 10; i++) {
    waiting.push({ hits: [chat([text("see you tomorrow")])] });
    await s().promiseTexts.look();
  }
  expect(now).toBe(start);
  expect(t.fake.promisingRequests).toHaveLength(8);
  expect(calls).toHaveLength(8);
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
  for (const [provider, name] of [
    ["opencode-free", "big-pickle"],
    ["openrouter", "x/y:free"],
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

test("the apps' switch: each is set alone, and it isn't there while others use the assistant", async () => {
  expect(await t.host.call("promises.setFinding", { texts: false })).toMatchObject({ mail: true, texts: false });
  expect(await t.host.call("promises.setFinding", { mail: false })).toMatchObject({ mail: false, texts: false });
  expect(await t.host.call("promises.setFinding", { mail: true, texts: true })).toMatchObject({ mail: true, texts: true });
  const { interests } = s();
  const { shared } = interests;
  interests.shared = () => true;
  try {
    expect(await t.host.call("promises.list", {})).not.toHaveProperty("texts");
  } finally {
    interests.shared = shared;
  }
}, 60_000);
