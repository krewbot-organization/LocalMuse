// Mail, calendars and Drive to a model whose provider may train on them (runtime/training.ts): asked once, in the chat that wants
// it, and nothing of them reaches the model before a yes. Real server and engine; the mailbox and the model's words are made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Message } from "../../src/protocol/models.ts";
import type { Training } from "../../src/runtime/training.ts";
import type { Follows } from "../../src/follows/follows.ts";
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
const BOTH: Array<"mail" | "calendar"> = ["mail", "calendar"];
const SECRET = "The gate code is heron";
/** The provider of the models in use, as far as the question goes; the scripted engine answers all the same. */
const realStarted = { of: undefined as unknown as ConstructorParameters<typeof Training>[0]["started"] };
const realProvider = { of: undefined as unknown as ConstructorParameters<typeof Training>[0]["provider"] };
/** What the run going on started with, where that differs. */
let startedWith: typeof provider;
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
  realStarted.of = deps().started;
  deps().provider = () => provider;
  deps().started = () => startedWith;
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(async () => {
  now = MON + ++day * DAY;
  provider = undefined;
  startedWith = undefined;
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
  expect(await t.host.call("training.set", { allow: true, covers: BOTH })).toMatchObject({ allowed: true });
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
  expect(await t.host.call("training.set", { allow: false, covers: BOTH })).toMatchObject({ allowed: false });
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
  await t.host.call("training.set", { allow: true, covers: BOTH });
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
  const follows = (s().follows as unknown as { d: { held(kind: string): Promise<boolean> } }).d;
  expect(await follows.held("mail")).toBe(true);
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  const list = box.provider.searchMail;
  let searched = 0;
  box.provider.searchMail = (...a) => (searched++, list(...a));
  const plan = { id: t.mainChatId, title: "Gate", prompt: "write to anna@acme.com" } as Parameters<
    NonNullable<typeof schedules.newsFor>
  >[0];
  await schedules.newsFor!(plan, now - DAY);
  expect(searched).toBe(0);
  await t.host.call("training.set", { allow: true, covers: BOTH });
  expect(await follows.held("mail")).toBe(false);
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

test("a run that started on a model that may train stays held after a switch", async () => {
  await t.host.call("training.state", {});
  startedWith = provider;
  provider = undefined;
  await s().training.check();
  const got = await result(t.mainChatId, "mail_search", { query: "gate" });
  expect(got).toContain("The model was changed while I was working on this");
  expect(got).not.toContain(SECRET);
  expect(open()).toEqual([]);
  // A friend's question about the calendar goes by it too.
  expect(await s().training.heldNow(["calendar"], "background")).toEqual([]);
  expect(await s().training.heldNow(["calendar"], "background", "friend x 1")).toEqual(["calendar"]);
  // With a yes for that one it's read.
  await s().settings.file.update((d) => void (d.training = { "opencode-free": { mail: true } }));
  expect(await result(t.mainChatId, "mail_search", { query: "gate" })).toContain(SECRET);
}, 60_000);

test("each run's model is the one it started with, whatever is chosen meanwhile", async () => {
  const { settings } = s();
  const { model } = settings;
  const use = (id: string, name: string) =>
    Object.defineProperty(settings, "model", { configurable: true, get: () => ({ ...model, provider: id, model: name, fastModel: name }) });
  let during: unknown[] = [];
  t.fake.enqueue(
    () => {
      use("openrouter", "x/paid");
      during = [realStarted.of(t.mainChatId)];
      return { tools: [tool("calendar_list", { from: "2027-01-04T00:00", to: "2027-01-05T00:00" })] };
    },
    () => {
      during.push(realStarted.of(t.mainChatId));
      return { text: "ok" };
    },
  );
  try {
    await t.ask(t.mainChatId, "what's on?");
  } finally {
    delete (settings as unknown as Record<string, unknown>).model;
  }
  // Claude's: it doesn't train, though what's chosen now is one nobody can say anything about.
  expect(during).toEqual([undefined, undefined]);
  s().turns["env"].runsOn!("pass", "big-pickle");
  s().turns["env"].ranOn!("pass");
  expect(realStarted.of("pass")).toBeUndefined();
  use("opencode-free", "big-pickle");
  s().turns["env"].runsOn!("pass", "big-pickle");
  delete (settings as unknown as Record<string, unknown>).model;
  expect(realStarted.of("pass")).toEqual({ id: "opencode-free", known: true });
  s().turns["env"].ranOn!("pass");
}, 60_000);

test("with nothing connected nobody is asked; a card stays while a Mac is only away", async () => {
  const { connected } = deps();
  deps().connected = () => [];
  try {
    await t.host.call("training.state", {});
    await s().training.check();
    await result(t.mainChatId, "search_everywhere", { query: "gate" });
    expect(open()).toEqual([]);
    const before = cards().length;
    // The tool's own answer, not that it's held.
    expect(await result(t.mainChatId, "mail_search", { query: "gate" })).not.toContain("with this model");
    expect(cards()).toHaveLength(before);
    expect(await t.host.call("training.state", {})).toEqual({});
    deps().connected = () => ["calendar"];
    await s().training.check();
    const [card] = open();
    deps().connected = () => [];
    await s().training.check();
    expect(open().map((c) => c.id)).toEqual([card!.id]);
  } finally {
    deps().connected = connected;
  }
}, 60_000);

test("a card that asks for more stays in the chat that waits; one after which they went on, or in a chat put away, starts nothing", async () => {
  await t.host.call("training.state", {});
  const { chat } = await t.host.call("chats.create", {});
  await result(chat.id, "mail_search", { query: "gate" });
  s().training.ask("texts", true);
  const [card] = open(chat.id);
  expect(card!.training!.covers).toEqual(["mail", "calendar", "texts"]);
  expect(open()).toEqual([]);
  s().training.ask("texts", false);
  t.fake.reset();
  t.fake.enqueue({ text: "Never mind then." });
  await t.ask(chat.id, "forget it");
  await t.host.call("training.answer", { messageId: card!.id, allow: true });
  await settle(t);
  expect(t.fake.mainRequests).toHaveLength(1);
}, 60_000);

test("gone unanswered: a task doesn't bring it back within the week, the check-in says it once", async () => {
  await t.host.call("training.state", {});
  const [card] = open();
  expect(s().training.waiting()?.text).toContain(
    "Until you've answered the card about this model, I'm leaving your mail and your calendar",
  );
  provider = undefined;
  await s().training.check();
  provider = { id: "opencode-free", known: true };
  await s().training.check();
  expect(await s().training.refuse(["mail"], { run: "chat", key: "task" })).toContain("Ask me for it in a chat");
  expect(open()).toEqual([]);
  expect(cards().find((c) => c.id === card!.id)).toMatchObject({ skipped: true });
  expect(s().training.waiting()?.text).toContain("I'll bring the question back");
  expect(s().training.waiting()?.text).toBeUndefined();
  expect(await s().training.refuse(["mail"], { run: "chat", guest: true })).toContain("The owner can allow it in Settings");
  // Asked for by the owner: back at once.
  await result(t.mainChatId, "mail_search", { query: "gate" });
  expect(open()).toHaveLength(1);
  expect(await s().training.refuse(["mail"], { run: "chat", guest: true })).toContain(
    "the owner's mail with this model until the owner has",
  );
  // Moved about or not: the same question, said already.
  expect(s().training.waiting()?.text).toBeUndefined();
  const { chat } = await t.host.call("chats.create", {});
  await result(chat.id, "mail_search", { query: "gate" });
  expect(s().training.waiting()?.text).toBeUndefined();
  // Put away with its chat: it comes back in the main one.
  await t.host.call("chats.archive", { chatId: chat.id, archived: true });
  await s().training.check();
  expect(open(chat.id)).toEqual([]);
  expect(open()).toHaveLength(1);
}, 60_000);

test("the switch answers only for what it showed", async () => {
  await t.host.call("training.state", {});
  const { connected } = deps();
  deps().connected = () => ["mail", "calendar", "drive"];
  try {
    await t.host.call("training.set", { allow: true, covers: BOTH });
    expect(s().settings.file.value.training).toEqual({ "opencode-free": { mail: true, calendar: true } });
  } finally {
    deps().connected = connected;
  }
});

test("held, the server posts nothing of it either: account notices and the week ahead", async () => {
  await t.host.call("training.state", {});
  const notices = (s().checkIn as unknown as { d: { notices: { addMissed(since: number): Promise<boolean> } } }).d.notices;
  const { addMissed } = notices;
  let asked = 0;
  notices.addMissed = () => (asked++, Promise.resolve(true));
  const week = (s().checkIn as unknown as { d: { weekAhead: { d: { enabled(): boolean } } } }).d.weekAhead.d;
  await s().settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  try {
    t.fake.enqueue({ text: "Nothing." }, { text: "Nothing." }, { text: "Nothing." });
    await s().checkIn.tick();
    expect(asked).toBe(0);
    expect(week.enabled()).toBe(false);
    await t.host.call("training.set", { allow: true, covers: BOTH });
    expect(week.enabled()).toBe(true);
    now += DAY;
    await s().checkIn.tick();
    expect(asked).toBe(1);
  } finally {
    notices.addMissed = addMissed;
  }
}, 60_000);

test("a list of models that doesn't come holds a read up briefly, and only once", async () => {
  const { settings, modelCatalog } = s();
  const { model } = settings;
  const { list } = modelCatalog;
  let asked = 0;
  modelCatalog.list = () => (asked++, new Promise(() => {}));
  const as = (name: string) =>
    Object.defineProperty(settings, "model", {
      configurable: true,
      get: () => ({ ...model, provider: "openrouter", model: name, fastModel: name }),
    });
  try {
    const took = async () => {
      const started = performance.now();
      await deps().prepare();
      return performance.now() - started;
    };
    as("x/known:free");
    expect(await took()).toBeLessThan(1000);
    now += 3_600_000;
    as("x/unlisted");
    // Two at once wait together: the second doesn't go ahead without it.
    const both = await Promise.all([took(), took()]);
    for (const ms of both) expect(ms).toBeGreaterThan(1500);
    for (const ms of both) expect(ms).toBeLessThan(4000);
    expect(await took()).toBeLessThan(1000);
    expect(asked).toBe(2);
  } finally {
    modelCatalog.list = list;
    delete (settings as unknown as Record<string, unknown>).model;
  }
}, 20_000);

test("only a voice calls' model may train: the check-in leaves nothing out, and doesn't say so", async () => {
  await t.host.call("training.state", {});
  deps().provider = (run) => (run === "any" ? provider : undefined);
  try {
    expect(s().training.held(["mail"], "background")).toEqual([]);
    expect(s().training.waiting()?.text).toBeUndefined();
  } finally {
    deps().provider = () => provider;
  }
});

test("'never mind' holds when the question is put again for more", async () => {
  await t.host.call("training.state", {});
  const { chat } = await t.host.call("chats.create", {});
  await result(chat.id, "mail_search", { query: "gate" });
  t.fake.enqueue({ text: "All right." });
  await t.ask(chat.id, "never mind");
  const { connected } = deps();
  deps().connected = () => ["mail", "calendar", "drive"];
  try {
    await s().training.check();
    expect(open(chat.id)).toEqual([]);
    expect(open().map((c) => c.training!.covers)).toEqual([["mail", "calendar", "drive"]]);
  } finally {
    deps().connected = connected;
  }
}, 60_000);

test("birthdays from the calendar aren't read while it's held, also when dates are told later", async () => {
  await t.host.call("training.state", {});
  const checkIn = s().checkIn as unknown as {
    d: { birthdays: { comingUp(day: string): Promise<unknown[]> } };
    birthdays(day: string): Promise<unknown[]>;
  };
  const { comingUp } = checkIn.d.birthdays;
  checkIn.d.birthdays.comingUp = () => Promise.resolve([{ text: "HERON" }]);
  try {
    expect(await checkIn.birthdays("2027-01-05")).toEqual([]);
    await t.host.call("training.set", { allow: true, covers: BOTH });
    expect(await checkIn.birthdays("2027-01-05")).toHaveLength(1);
  } finally {
    checkIn.d.birthdays.comingUp = comingUp;
  }
}, 60_000);

test("a model chosen while a check-in gathers what's new: it fails, and nothing of it goes along", async () => {
  await t.host.call("training.state", {});
  provider = undefined;
  await s().training.check();
  const { d } = s().checkIn as unknown as { d: { planLinks(...a: unknown[]): Promise<unknown> } };
  const { planLinks } = d;
  d.planLinks = () => ((provider = { id: "opencode-free", known: true }), Promise.resolve(undefined));
  now += DAY;
  t.fake.reset();
  const { turns } = s();
  const { runHidden } = turns;
  const ran: string[] = [];
  turns.runHidden = (h) => (ran.push(h.passId ?? ""), runHidden.call(turns, h));
  try {
    expect(await s().checkIn.tick()).toMatchObject({ ran: true, ok: false });
  } finally {
    d.planLinks = planLinks;
    turns.runHidden = runHidden;
  }
  expect(ran.filter((id) => id.startsWith("check-in"))).toEqual([]);
}, 60_000);

test("a card doesn't ask about what the switch has answered since, and a new one is said again when it goes", async () => {
  await t.host.call("training.state", {});
  expect(open()).toHaveLength(1);
  const { connected } = deps();
  deps().connected = () => ["mail"];
  try {
    await t.host.call("training.set", { allow: false, covers: ["mail"] });
    expect(open()).toEqual([]);
  } finally {
    deps().connected = connected;
  }
  await s().settings.file.update((f) => void delete f.training);
  const gone = async () => {
    provider = undefined;
    await s().training.check();
    provider = { id: "opencode-free", known: true };
    await s().training.check();
    return s().training.waiting()?.text;
  };
  // Put again at once after the answer was taken back, then gone for the week.
  await gone();
  expect(await gone()).toContain("I'll bring the question back");
  now += 8 * DAY;
  await s().training.check();
  expect(open()).toHaveLength(1);
  expect(await gone()).toContain("I'll bring the question back");
}, 60_000);

test("a card about texts alone outlasts a restart: it isn't over before they're looked at", async () => {
  await t.host.call("training.state", {});
  const { connected } = deps();
  deps().connected = () => [];
  const { training } = s();
  try {
    training.ask("texts", true);
    await training.check();
    const [card] = open();
    expect(card!.training!.covers).toEqual(["texts"]);
    training["texts"] = undefined;
    await training.check();
    expect(open().map((c) => c.id)).toEqual([card!.id]);
    // Not wanted any more: it goes.
    training.ask("texts", false);
    expect(open()).toEqual([]);
  } finally {
    deps().connected = connected;
  }
});

test("texts asked about in a chat are on the same card; a no to them keeps the promises' off too", async () => {
  await t.host.call("training.state", {});
  const { mac, training, settings } = s();
  const asked: string[] = [];
  mac.register("texts", ["mac_messages_search", "mac_messages_chats", "mac_messages_read"], (e) => {
    const event = e as unknown as { type: string; callId: string; tool: string };
    if (event.type !== "mac.call") return;
    asked.push(event.tool);
    queueMicrotask(() => mac.result("texts", event.callId, { text: SECRET }));
  });
  try {
    for (const name of ["mac_messages_search", "mac_messages_chats", "mac_messages_read"]) {
      const got = await result(t.mainChatId, name, name === "mac_messages_read" ? { chat: "iMessage;-;+15550100" } : {});
      expect(got).toContain("I can't read your text messages with this model until you've answered the card");
      expect(got).not.toContain(SECRET);
    }
    expect(asked).toEqual([]);
    const [card] = open();
    expect(open()).toHaveLength(1);
    expect(card!.training).toMatchObject({ covers: ["mail", "calendar", "messages"], title: "Read your mail with this model?" });
    expect(card!.training!.text).toContain("the mail, calendar events and text messages I read for you");
    expect(await training.refuse(["messages"], { run: "chat", guest: true })).toContain(
      "I can't read text messages with this model until the owner",
    );
    // A check-in reads none: it doesn't say it leaves them out.
    expect(training.waiting()?.text).toContain("I'm leaving your mail and your calendar out");
    t.fake.fallback = () => ({ text: "ok" });
    await t.host.call("training.answer", { messageId: card!.id, allow: true });
    await settle(t);
    expect(await result(t.mainChatId, "mac_messages_search", {})).toContain(SECRET);
    // The yes was for what they ask about, not for looking through them for promises.
    expect(training.allowed("texts")).toBe(false);
    const both = { mail: true, calendar: true, messages: true, texts: true };
    await settings.file.update((d) => void (d.training = { "opencode-free": both }));
    expect(training.allowed("texts")).toBe(true);
    const { title, covers } = await t.host.call("training.state", {});
    expect(title).toBe("Let this model read your mail, your calendar and your text messages");
    await t.host.call("training.set", { allow: false, covers: covers! });
    expect(training.allowed("texts")).toBe(false);
    // Nor is there a question about them after that no.
    await settings.file.update((d) => void delete d.training!["opencode-free"]!.texts);
    training.ask("texts", true);
    expect(open()).toEqual([]);
  } finally {
    training.ask("texts", false);
    mac.unregister("texts");
  }
}, 60_000);

test("a guest hears that it was the owner's choice; only what hasn't been named yet notifies; a follow's start isn't held", async () => {
  await t.host.call("training.state", {});
  const { training, mac } = s();
  const { connected } = deps();
  const connect = (...what: ReturnType<typeof connected>) => (deps().connected = () => what);
  try {
    const alerts = async (...what: ReturnType<typeof connected>) => {
      connect(...what);
      await training.check();
      return training.waiting()?.alert;
    };
    expect(await alerts("mail")).toBe(true);
    expect(await alerts("mail", "calendar")).toBe(true);
    expect(await alerts("mail")).toBeUndefined();
    expect(await alerts("calendar")).toBeUndefined();
    expect(await alerts("mail", "calendar", "messages")).toBeUndefined();
    mac.register("texts", ["mac_messages_read"], (e) => {
      const event = e as unknown as { type: string; callId: string };
      if (event.type === "mac.call") queueMicrotask(() => mac.result("texts", event.callId, { text: SECRET }));
    });
    const follows = (s().follows as unknown as { d: ConstructorParameters<typeof Follows>[0] }).d;
    const read = async (start?: boolean) => (await follows.mac(t.mainChatId, "mac_messages_read", { chat: "iMessage;-;+1" }, start))?.text;
    expect(await follows.held!("text")).toBe(true);
    expect(await read(true)).toContain(SECRET);
    expect(await read()).not.toContain(SECRET);
    await t.host.call("training.set", { allow: false, covers: ["mail", "calendar", "messages"] });
    expect(await training.refuse(["messages"], { run: "chat", guest: true })).toContain(
      "The owner has chosen not to have text messages read",
    );
  } finally {
    deps().connected = connected;
    mac.unregister("texts");
  }
}, 60_000);

test("what the check-in leaves out comes with a notification, once", async () => {
  await t.host.call("training.state", {});
  const { d } = s().checkIn as unknown as { d: { alert(chatId: string, messageId: string, body: string): void } };
  const { alert } = d;
  const told: string[] = [];
  d.alert = (_, __, body) => void told.push(body);
  t.fake.fallback = () => ({ text: "Nothing." });
  try {
    await s().checkIn.tick();
    now += 3 * 3_600_000;
    await s().checkIn.tick();
  } finally {
    d.alert = alert;
  }
  expect(told.filter((x) => x.includes("out of my check-ins"))).toHaveLength(1);
}, 60_000);
