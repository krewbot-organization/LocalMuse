// Mail, calendars and Drive to a model whose provider may train on them (runtime/training.ts): asked once, in the chat that wants
// it, and nothing of them reaches the model before a yes. Real server and engine; the mailbox and the model's words are made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Message } from "../../src/protocol/models.ts";
import type { Training } from "../../src/runtime/training.ts";
import { ownerCalendar } from "../../src/friends/calendar.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { forbiddenChanges } from "../../src/security/critical.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { settle, startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const MON = localToInstant("2027-01-04T07:05", tz);
const DAY = 86_400_000;
let now = MON;
let day = 0;
let t: TestServer;
const s = () => t.app.services;
const box = new FakeMailbox("me@example.com");
const SECRET = "The gate code is heron";
/** The provider of the models in use, as far as the question goes; the scripted engine answers all the same. */
const realProvider = { of: undefined as unknown as ConstructorParameters<typeof Training>[0]["provider"] };
let provider: { id: "opencode-free" | "google"; known: boolean } | undefined;
const deps = () => (s().training as unknown as { d: ConstructorParameters<typeof Training>[0] }).d;

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const cards = (chatId = t.mainChatId) =>
  s()
    .chats.listMessages(chatId, { limit: 200 })
    .messages.flatMap((m: Message) => m.parts.flatMap((p) => (p.type === "card" && p.card === "training" ? [{ id: m.id, ...p }] : [])));
const open = (chatId?: string) => cards(chatId).filter((c) => !c.done);
/** One call in a chat; what the model got back. */
const result = async (chatId: string, name: string, input: Record<string, unknown>) => {
  let got = "";
  t.fake.enqueue({ tools: [tool(name, input)] }, (req) => {
    got = req.toolResults[0]!.text;
    return { text: "ok" };
  });
  await t.ask(chatId, "please look");
  return got;
};
const everything = () => JSON.stringify(t.fake.mainRequests.map((r) => r.body));

beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
  box.deliver({ id: "m1", threadId: "t1", from: "Anna <anna@acme.com>", to: "me@example.com", subject: SECRET, date: "Mon, 4 Jan 2027 06:00 +0000", body: SECRET }); // prettier-ignore
  realProvider.of = deps().provider;
  deps().provider = () => provider;
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(async () => {
  now = MON + ++day * DAY;
  provider = undefined;
  await s().training.check();
  await s().settings.file.update((d) => void delete d.training);
  s().db.query("DELETE FROM kv WHERE key LIKE 'training.%'").run();
  t.fake.reset();
  provider = { id: "opencode-free", known: true };
});

test("nothing is held back before an app that knows the card has been there", async () => {
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
  expect(open()).toEqual([]);
}, 60_000);

test("asked in the chat that wants it; after a yes it goes on by itself", async () => {
  const state = await t.host.call("training.state", {});
  expect(state).toMatchObject({
    provider: "opencode-free",
    covers: ["mail", "calendar"],
    title: "Let this model read your mail and your calendar",
    allowed: false,
  });
  const { chat } = await t.host.call("chats.create", {});
  const got = await result(chat.id, "mail_search", { query: "gate" });
  expect(got).toContain("I can't read your mail with this model until you've answered the card: its provider may train on what it gets.");
  expect(everything()).not.toContain(SECRET);
  // Moved there from the main chat, where it had come up first.
  expect(open()).toEqual([]);
  const [card] = open(chat.id);
  expect(card!.training).toEqual({
    provider: "opencode-free",
    covers: ["mail", "calendar"],
    title: "Read your mail with this model?",
    text: "You're using a free model. Its provider may use what it gets to train its models. That would include the mail and calendar events I read for you, and what other people wrote in them.",
  });
  t.fake.reset();
  let again = "";
  t.fake.enqueue({ tools: [tool("mail_search", { query: "gate" })] }, (req) => {
    again = req.toolResults[0]!.text;
    return { text: "It's heron." };
  });
  await t.host.call("training.answer", { messageId: card!.id, allow: true });
  await settle(t);
  expect(t.fake.mainRequests[0]!.lastUser).toContain(
    "you may read their mail and their calendar with this model. Carry on with what they asked.",
  );
  expect(again).toContain(SECRET);
  expect(s().settings.file.value.training).toEqual({ "opencode-free": { mail: true, calendar: true } });
  expect(await t.host.call("training.state", {})).toMatchObject({ allowed: true });
  // Another provider that may train asks for itself.
  provider = { id: "google", known: true };
  expect(await result(t.mainChatId, "calendar_list", { from: "2027-01-04T00:00", to: "2027-01-05T00:00" })).toContain("your calendar");
  expect(open()[0]!.training!.text).toContain("free tier");
}, 60_000);

test("kept off: said plainly, not asked again, and the switch takes it back", async () => {
  await t.host.call("training.state", {});
  await result(t.mainChatId, "mail_read", { threadId: "t1" });
  const before = cards().length;
  await t.host.call("training.answer", { messageId: open()[0]!.id, allow: false });
  for (const [name, input] of [
    ["mail_search", { query: "gate" }],
    ["mail_read", { threadId: "t1" }],
    ["search_everywhere", { query: "gate" }],
  ] as const) {
    const got = await result(t.mainChatId, name, input);
    expect(got).toContain("You've chosen not to have your mail read with this model");
    expect(got).not.toContain(SECRET);
  }
  expect(cards()).toHaveLength(before);
  expect(await t.host.call("training.set", { allow: true })).toMatchObject({ allowed: true });
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
  expect(await t.host.call("training.set", { allow: false })).toMatchObject({ allowed: false });
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).not.toContain(SECRET);
  // What the person dictates still goes.
  expect(await result(t.mainChatId, "mail_draft", { to: ["anna@acme.com"], subject: "Hi", body: "Hello" })).not.toContain("this model");
}, 60_000);

test("the check-in leaves mail out until there's an answer, says so once, and then reads what came meanwhile", async () => {
  const tick = (h: number) => {
    now = MON + day * DAY + h * 3_600_000;
    return s().checkIn.tick();
  };
  provider = undefined;
  t.fake.enqueue({ text: "Nothing." });
  await tick(0);
  provider = { id: "opencode-free", known: true };
  await t.host.call("training.state", {});
  t.fake.reset();
  box.deliver({ id: "m2", threadId: "t2", from: "Ben <ben@acme.com>", to: "me@example.com", subject: "Boiler on Friday", date: "Mon, 4 Jan 2027 06:00 +0000", body: "Boiler" }); // prettier-ignore
  const said = () =>
    s()
      .chats.listMessages(t.mainChatId, { limit: 200 })
      .messages.filter((m: Message) => m.parts.some((p) => p.type === "text" && p.text.includes("out of my check-ins"))).length;
  const had = said();
  await tick(2);
  await tick(4);
  expect(said()).toBe(had + 1);
  // The next day's morning pass runs, without it.
  day++;
  t.fake.enqueue({ text: "Nothing." });
  await tick(0);
  expect(t.fake.mainRequests.length).toBeGreaterThan(0);
  expect(everything()).toContain("Left out of this check-in");
  expect(everything()).not.toContain("Boiler");
  expect(said()).toBe(had + 1);
  expect(open()).toHaveLength(1);
  await t.host.call("training.set", { allow: true });
  expect(open()).toEqual([]);
  t.fake.reset();
  t.fake.enqueue({ text: "Nothing." });
  await tick(2);
  expect(everything()).toContain("Boiler on Friday");
}, 90_000);

test("replies to a sent mail and a task's news wait too", async () => {
  const { schedules } = s();
  expect(s().training.held(["mail"], "chat")).toEqual([]);
  await t.host.call("training.state", {});
  const follows = (s().follows as unknown as { d: { mail: { held(): Promise<boolean> } } }).d;
  expect(await follows.mail.held()).toBe(true);
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  const list = box.provider.searchMail;
  let searched = 0;
  box.provider.searchMail = (...a) => (searched++, list(...a));
  const plan = { id: t.mainChatId, title: "Gate", prompt: "write to anna@acme.com" } as Parameters<
    NonNullable<typeof schedules.newsFor>
  >[0];
  await schedules.newsFor!(plan, now - DAY);
  expect(searched).toBe(0);
  await t.host.call("training.set", { allow: true });
  expect(await follows.mail.held()).toBe(false);
  await schedules.newsFor!(plan, now - DAY);
  expect(searched).toBeGreaterThan(0);
  box.provider.searchMail = list;
}, 60_000);

test("a model nobody can say anything about is read with as before; one that doesn't train has nothing to switch", async () => {
  await t.host.call("training.state", {});
  provider = { id: "opencode-free", known: false };
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
  provider = undefined;
  await s().training.check();
  expect(open()).toEqual([]);
  expect(await t.host.call("training.state", {})).toEqual({});
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
}, 60_000);

test("the assistant can't say yes, nor take back a no", () => {
  const was = { training: { google: { mail: false } } };
  for (const [from, to] of [
    [{}, { training: { google: { mail: true } } }],
    [{}, { training: { google: { calendar: true } } }],
    [{}, { training: { google: { drive: true } } }],
    [was, {}],
  ] as const)
    expect(forbiddenChanges(from as never, to as never)).not.toEqual([]);
  expect(forbiddenChanges({} as never, was as never)).toEqual([]);
});

test("which models it's about: Gemini, free ones that don't say they don't train, and either of the two in use", () => {
  const { settings } = s();
  const { model } = settings;
  const of = (id: string, main: string, fast: string) => {
    Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...model, provider: id, model: main, fastModel: fast }) });
    try {
      return [realProvider.of("chat"), realProvider.of("background")].map((p) => p && (p.known ? p.id : "nobody knows"));
    } finally {
      delete (settings as unknown as Record<string, unknown>).model;
    }
  };
  expect(of("google", "gemini", "gemini")).toEqual(["google", "google"]);
  expect(of("opencode-free", "big-pickle", "big-pickle")).toEqual(["opencode-free", "opencode-free"]);
  expect(of("opencode-free", "beam-free", "beam-free")).toEqual([undefined, undefined]);
  expect(of("opencode-free", "beam-free", "big-pickle")).toEqual([undefined, "opencode-free"]);
  expect(of("openrouter", "x/y:free", "x/y:free")).toEqual(["openrouter", "openrouter"]);
  expect(of("openrouter", "x/unlisted", "x/unlisted")).toEqual(["nobody knows", "nobody knows"]);
  expect(of("claude-subscription", "claude-opus-5-6", "claude-haiku-5-5")).toEqual([undefined, undefined]);
});

test("one card: something connected later widens it; texts stand on it too", async () => {
  await t.host.call("training.state", {});
  const { connected } = deps();
  deps().connected = () => ["mail"];
  try {
    await s().training.check();
    s().training.ask("texts", true);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.training).toMatchObject({ covers: ["mail", "texts"], title: "Read your mail with this model?" });
    expect(open()[0]!.training!.text).toContain("your texts that name a day or time");
    deps().connected = () => ["mail", "drive"];
    await s().training.check();
    expect(open().map((c) => c.training!.covers)).toEqual([["mail", "drive", "texts"]]);
    // Fewer: the card still fits.
    deps().connected = () => ["drive"];
    const { id } = open()[0]!;
    await s().training.check();
    expect(open().map((c) => c.id)).toEqual([id]);
  } finally {
    deps().connected = connected;
    s().training.ask("texts", false);
  }
});

test("a friend's question isn't answered from the calendar without a yes", async () => {
  let read = 0;
  const from = (held: boolean) =>
    ownerCalendar({
      accounts: { list: () => (read++, []) } as never,
      connections: {} as never,
      macAvailable: () => false,
      held: () => Promise.resolve(held),
    })("2027-01-04", "2027-01-05");
  expect(await from(true)).toEqual({ events: [], read: 0, unread: 1 });
  expect(read).toBe(0);
  await from(false);
  expect(read).toBe(1);
});
