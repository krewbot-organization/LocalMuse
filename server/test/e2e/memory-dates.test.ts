// What changed stays changed, and a date months ahead isn't lost: the after-chat pass gets today's date and each
// message's date, so a date "this year" keeps its year; it sees the pages a chat names, so a new value replaces the old
// line there; the nightly pass is told what stopped being true; and the morning check-in mentions a remembered date
// once, about two weeks ahead, through a restart, only in its current version, never when it's already on the
// calendar or the person asked not to hear about it again, and a guest's only in that guest's chat.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fact } from "../../src/memory/facts.ts";
import { NIGHT_CURSOR } from "../../src/memory/night.ts";
import { NEW_CONTACT_DETAIL } from "../../src/memory/instructions.ts";
import { dayName } from "../../src/memory/pass.ts";
import { kvSet } from "../../src/db/database.ts";
import type { Message } from "../../src/protocol/models.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2031-01-07T10:00");

let t: TestServer;
let memory: string;
// Its own home, kept across a restart.
const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-test-")));
const start = async () => {
  t = await startTestServer({ clock: () => now, memoryQuietMs: 200, home });
  memory = join(t.dirs.userDir, "memory");
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
};
beforeAll(() => start(), 30_000);
afterAll(async () => {
  await t?.stop();
  rmSync(home, { recursive: true, force: true });
}, 30_000);
beforeEach(() => t.fake.reset());

const read = (name: string) => (existsSync(join(memory, name)) ? readFileSync(join(memory, name), "utf8") : "");
const facts = () => t.app.services.db.query("SELECT * FROM facts ORDER BY at, id").all() as Fact[];
const fact = (text: string) => facts().find((f) => f.text === text)!;
const userMessage = async (chatId: string, text: string) => {
  const { messages } = await t.host.call("messages.list", { chatId });
  return messages.find((m: Message) => m.author === "user" && textOf(m) === text)?.id as string | undefined;
};
/** The user says it; the pass answers with these facts (citing that message). */
const tell = async (chatId: string, said: string, answer: Array<Record<string, unknown>>) => {
  let id = "";
  t.fake.remembering = () => ({ text: JSON.stringify(answer.map((f) => ({ quote: said, ...f, message_id: id }))) });
  t.fake.enqueue({ text: "Noted." });
  const ask = t.ask(chatId, said);
  id = (await until("the user's message", () => userMessage(chatId, said)))!;
  await ask;
  await until("the pass", () => t.fake.rememberingRequests.length > 0 && facts().some((f) => f.message_id === id));
  return t.fake.rememberingRequests.at(-1)!;
};
const agentTexts = (chatId: string) =>
  t.app.services.chats
    .listMessages(chatId, { limit: 200 })
    .messages.filter((m) => m.author === "agent")
    .map(textOf);
const tick = (local: string) => {
  now = at(local);
  return t.app.services.checkIn.tick();
};

describe("dates and replaced facts in memory", () => {
  test("a date months ahead keeps its year, survives a restart, and is mentioned once, two weeks before", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Boat" });
    const req = await tell(chat.id, "My boat licence runs out on 9 November this year.", [
      {
        type: "event",
        confidence: "high",
        text: "The boat licence runs out on 9 November 2031",
        page: "MEMORY.md",
        on: "2031-11-09",
        until: "2031-11-09",
      },
    ]);
    // The pass knows today, and when each message was sent.
    expect(req.lastUser).toContain(`Today is ${dayName(now, tz)}.`);
    expect(req.lastUser).toMatch(/<message id="[^"]+" author="user" date="[^"]+ \d{4}">/);
    expect(fact("The boat licence runs out on 9 November 2031")).toMatchObject({ on_day: "2031-11-09", status: "active" });

    // A restart on the same data, then months go by.
    await t.stop();
    await start();

    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2031-10-25T07:05")).toMatchObject({ ran: true, morning: true });
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("boat licence"))).toEqual([]);

    // Fourteen days before: once, in the main chat, with a notification.
    const alert = t.host.waitFor((e) => e.type === "alert" && e.body.includes("boat licence"), 10_000);
    t.fake.enqueue((r) => {
      expect(r.lastUser).toContain("The boat licence runs out on 9 November 2031 (2031-11-09)");
      return { text: "Nothing urgent." };
    });
    expect(await tick("2031-10-26T07:05")).toMatchObject({ ran: true, morning: true, ok: true });
    // Never before 9:00: it waits, and the clock is set for it.
    expect(t.app.services.checkIn.nextDueAt()).toBe(at("2031-10-26T09:00"));
    await tick("2031-10-26T08:59");
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("boat licence"))).toEqual([]);
    await tick("2031-10-26T09:00");
    await alert;
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("boat licence"))).toEqual([
      "Coming up, Sunday 9 November: The boat licence runs out on 9 November 2031",
    ]);

    t.fake.enqueue((r) => {
      expect(r.lastUser).not.toContain("boat licence");
      return { text: "Nothing urgent." };
    });
    await tick("2031-10-27T07:05");
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("boat licence"))).toHaveLength(1);
  }, 120_000);

  test("an end date the model put in last year is dropped, not expired at once", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Kiln" });
    await tell(chat.id, "The kiln service is due on 2 December this year.", [
      { type: "event", confidence: "high", text: "Kiln service due 2 December", page: "MEMORY.md", on: "2025-12-02", until: "2025-12-02" },
    ]);
    expect(fact("Kiln service due 2 December")).toMatchObject({ on_day: null, valid_until: null, status: "active" });
    // Every chat is told how to keep a contact's new number without losing the old one.
    expect(JSON.stringify(t.fake.mainRequests.at(-1)!.body)).toContain(NEW_CONTACT_DETAIL.slice(0, 80));
  }, 60_000);

  test("a new value replaces the old line on the page the chat names, not beside it; the old one is still findable", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Club" });
    await tell(chat.id, "Mia is the rowing club's treasurer.", [
      {
        type: "relationship",
        confidence: "high",
        text: "Mia is the rowing club's treasurer",
        page: "pages/rowing-club.md",
        line1: "Rowing club: the user rows there on Saturdays",
      },
    ]);
    // Same club, first line written with the slug in front: the same page, not rowing-club-2.
    await tell(chat.id, "I row with the rowing club on Saturdays.", [
      {
        type: "fact",
        confidence: "high",
        text: "Rows with the club on Saturdays",
        page: "pages/rowing-club.md",
        line1: "rowing-club: Rowing club: the user rows there on Saturdays",
      },
    ]);
    expect(existsSync(join(memory, "pages/rowing-club-2.md"))).toBe(false);

    t.fake.reset();
    const req = await tell(chat.id, "Mia moved over: she's the club's secretary now.", [
      {
        type: "relationship",
        confidence: "high",
        text: "Mia is the rowing club's secretary (was treasurer)",
        page: "pages/mia.md",
        line1: "Mia: a friend from the rowing club",
        replaces: "Mia is the rowing club's treasurer",
        quote: "she's the club's secretary now",
      },
    ]);
    expect(req.lastUser).toContain('<page path="pages/rowing-club.md">');
    expect(req.lastUser).toContain("- Mia is the rowing club's treasurer");
    expect(read("pages/rowing-club.md")).not.toContain("treasurer");
    expect(read("pages/mia.md")).toContain("- Mia is the rowing club's secretary (was treasurer)");
    const old = facts().find((f) => f.text === "Mia is the rowing club's treasurer")!;
    expect(old.status).toBe("superseded");
    expect(fact("Mia is the rowing club's secretary (was treasurer)").replaces).toBe(old.id);
    // "What was it before?" still has an answer.
    expect(t.app.services.facts.replacedBy(old.id)!.text).toBe("Mia is the rowing club's secretary (was treasurer)");
  }, 90_000);

  test("changed twice: the latest stands; the nightly pass is told the old ones no longer hold", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Desk" });
    await tell(chat.id, "I sit on the third floor.", [
      { type: "fact", confidence: "high", text: "Sits on the third floor", page: "USER.md" },
    ]);
    await tell(chat.id, "We moved: I'm on the fifth floor now.", [
      { type: "fact", confidence: "high", text: "Sits on the fifth floor", page: "USER.md", replaces: "Sits on the third floor" },
    ]);
    await tell(chat.id, "Moved again, second floor.", [
      { type: "fact", confidence: "high", text: "Sits on the second floor", page: "USER.md", replaces: "Sits on the fifth floor" },
    ]);
    expect(read("USER.md")).toContain("- Sits on the second floor");
    expect(read("USER.md")).not.toMatch(/third floor|fifth floor/);
    expect(
      facts()
        .filter((f) => f.text.startsWith("Sits on") && f.status === "active")
        .map((f) => f.text),
    ).toEqual(["Sits on the second floor"]);

    await t.host.call("memory.set", { page: "now", text: "# NOW.md\n\n- Desk on the third floor\n" });
    const tidying: typeof t.fake.tidying = (req) => {
      expect(req.lastUser).toContain("<no_longer_true>");
      expect(req.lastUser).toContain("“Sits on the fifth floor” → replaced by “Sits on the second floor”");
      expect(req.lastUser).toContain("A line that still says something under <no_longer_true> is changed or dropped.");
      return { text: JSON.stringify({ now: "# NOW.md\n\n- Desk on the second floor\n" }) };
    };
    // The user's own NOW line would be kept: this one is the agent's (written through the card here, so the pass may
    // not drop it); the check is that the pass is told.
    // The last chat pass ends by starting the nightly one when it's late: both are over before the cursor is reset.
    await t.app.services.memoryPass?.settled();
    await t.app.services.nightPass!.settled();
    t.fake.reset();
    t.fake.tidying = tidying;
    kvSet(t.app.services.db, NIGHT_CURSOR, "0");
    await t.app.services.nightPass!.run();
    expect(t.fake.tidyingRequests).toHaveLength(1);
  }, 90_000);

  test("a line struck through on a page ends its fact and never becomes one", async () => {
    writeFileSync(join(memory, "MEMORY.md"), `${read("MEMORY.md").trimEnd()}\n- Parks on Elm Street\n`);
    let hash = await t.app.services.wiki.commitIfChanged('Reply in "Test"');
    t.app.services.facts.track("MEMORY.md", await t.app.services.wiki.pageChange(hash!, "MEMORY.md"));
    writeFileSync(join(memory, "MEMORY.md"), read("MEMORY.md").replace("- Parks on Elm Street", "- ~~Parks on Elm Street~~ (moved)"));
    hash = await t.app.services.wiki.commitIfChanged('Reply in "Test"');
    t.app.services.facts.track("MEMORY.md", await t.app.services.wiki.pageChange(hash!, "MEMORY.md"));
    expect(
      facts()
        .filter((f) => f.text.includes("Elm Street"))
        .map((f) => [f.text, f.status]),
    ).toEqual([["Parks on Elm Street", "superseded"]]);
  }, 30_000);
});

describe("a reminder months ahead", () => {
  /** The agent calls one schedules tool in the main chat; the tool's answer comes back as its reply. */
  const agentCalls = async (name: string, input: Record<string, unknown>) => {
    t.fake.enqueue({ tools: [{ name: `mcp__krewbot__${name}`, input }] }, (req) => ({ text: req.toolResults[0]!.text }));
    return textOf(await t.ask(t.mainChatId, "please", { timeZone: tz }));
  };
  const reminded = async () =>
    (await t.host.call("messages.list", { chatId: t.mainChatId })).messages
      .flatMap((m: Message) => m.parts.map((p) => (p.type === "card" && p.card === "notice" ? p.notice!.text : "")))
      .filter((x: string) => x.startsWith("Reminder: "));

  test("set months ahead, it survives a fresh start and a restart, fires once at the time it was moved to; a cancelled one never", async () => {
    now = at("2033-01-10T09:00");
    expect(await agentCalls("create_schedule", { kind: "reminder", title: "Renew the fishing permit", at: "2033-09-20T09:00" })).toContain(
      "Created",
    );
    expect(await agentCalls("create_schedule", { kind: "reminder", title: "Book the chimney sweep", at: "2033-09-21T09:00" })).toContain(
      "Created",
    );
    const permit = t.app.services.schedules.list().find((s) => s.title === "Renew the fishing permit")!;
    const sweep = t.app.services.schedules.list().find((s) => s.title === "Book the chimney sweep")!;

    // The chat is summarized away, the server restarts, months pass.
    await t.host.call("chats.startFresh", {});
    await t.stop();
    now = at("2033-06-01T09:00");
    await start();
    expect(t.app.services.schedules.list().map((s) => s.title)).toEqual(expect.arrayContaining([permit.title, sweep.title]));

    // A later change moves one and cancels the other.
    expect(await agentCalls("update_schedule", { id: permit.id, at: "2033-09-25T09:00" })).not.toMatch(/error|refused/i);
    expect(await agentCalls("delete_schedule", { id: sweep.id })).not.toMatch(/error|refused/i);

    now = at("2033-09-20T09:30");
    await t.app.services.schedules.tick();
    expect(await reminded()).toEqual([]);
    now = at("2033-09-25T09:01");
    await t.app.services.schedules.tick();
    await until("the reminder", async () => (await reminded()).length > 0);
    now = at("2033-09-26T09:01");
    await t.app.services.schedules.tick();
    const told = await reminded();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("Renew the fishing permit");
    expect(told.some((x: string) => x.includes("chimney"))).toBe(false);
  }, 120_000);
});

describe("the check-in's remembered dates", () => {
  const add = (text: string, on: string, o: Partial<Omit<Fact, "yearly">> & { yearly?: boolean } = {}) =>
    t.app.services.facts.add({ type: "event", confidence: "high", text, quote: "", page: "MEMORY.md", on_day: on, ...o });

  test("only the current version; not one the person hushed; not one already on the calendar; several in one message", async () => {
    now = at("2032-03-01T06:00");
    const old = add("Dentist on 12 March", "2032-03-12");
    const moved = add("Dentist on 14 March (moved from the 12th)", "2032-03-14", { replaces: old });
    t.app.services.facts.setStatus([old], "superseded");
    const hushed = add("Gym membership renews on 10 March", "2032-03-10");
    t.app.services.facts.hush(hushed);
    const onCalendar = add("Quiz night on 11 March", "2032-03-11");
    add("Sam's birthday", "1990-03-13", { yearly: true });
    add("Lease renewal due 30 April", "2032-04-30");

    t.fake.enqueue((r) => {
      expect(r.lastUser).not.toContain("Dentist on 12 March");
      expect(r.lastUser).not.toContain("Gym membership");
      expect(r.lastUser).not.toContain("Lease renewal");
      return { text: `Nothing urgent.\n**Covered:** ${onCalendar}` };
    });
    await tick("2032-03-01T07:05");
    await tick("2032-03-01T09:00");
    const said = agentTexts(t.mainChatId).filter((m) => m.startsWith("Coming up"));
    expect(said.at(-1)).toBe(
      "Coming up:\n- Saturday 13 March: Sam's birthday\n- Sunday 14 March: Dentist on 14 March (moved from the 12th)",
    );
    expect(agentTexts(t.mainChatId).some((m) => m.includes("Covered:"))).toBe(false);
    expect(t.app.services.facts.get(moved)!.told_for).toBe("2032-03-14");
    // Next year's birthday comes round again.
    expect(t.app.services.facts.comingUp("2033-03-01").map((f) => f.day)).toContain("2033-03-13");
  }, 60_000);

  test("a guest's date goes to that guest's chat only, never the main one, not even once that chat is gone", async () => {
    now = at("2032-05-01T06:00");
    const { chat } = await t.host.call("chats.create", { title: "Guest's chat" });
    const { chat: gone } = await t.host.call("chats.create", { title: "Guest's old chat" });
    add("Passport photo appointment on 9 May", "2032-05-09", { chat_id: chat.id, asker: "guest-account" });
    add("Vet appointment on 10 May", "2032-05-10", { chat_id: gone.id, asker: "guest-account" });
    await t.host.call("chats.delete", { chatId: gone.id });
    t.fake.enqueue((r) => {
      // The owner's check-in isn't given a guest's dates.
      expect(r.lastUser).not.toContain("Passport photo");
      return { text: "Nothing urgent." };
    });
    await tick("2032-05-01T07:05");
    await tick("2032-05-01T09:00");
    expect(agentTexts(chat.id)).toContain("Coming up, Sunday 9 May: Passport photo appointment on 9 May");
    expect(agentTexts(t.mainChatId).some((m) => /Passport photo|Vet appointment/.test(m))).toBe(false);
  }, 60_000);

  test("only the morning pass brings a date up; a reworded dated line keeps its day; a bad day never breaks the check-in", async () => {
    now = at("2032-07-01T06:00");
    t.fake.enqueue({ text: "Nothing urgent." });
    await tick("2032-07-01T07:05");
    add("Broken day", "2032-13-01");
    add("Another broken day", "1990-00-10", { yearly: true });
    // A dated line a reply rewrote: the new line keeps the day.
    writeFileSync(join(memory, "MEMORY.md"), `${read("MEMORY.md").trimEnd()}\n- Window cleaner on 9 July\n`);
    let hash = await t.app.services.wiki.commitIfChanged('Reply in "Test"');
    t.app.services.facts.track("MEMORY.md", await t.app.services.wiki.pageChange(hash!, "MEMORY.md"));
    t.app.services.db.query("UPDATE facts SET on_day = '2032-07-09' WHERE text = 'Window cleaner on 9 July'").run();
    writeFileSync(
      join(memory, "MEMORY.md"),
      read("MEMORY.md").replace("- Window cleaner on 9 July", "- Window cleaner comes on 9 July, 8am"),
    );
    hash = await t.app.services.wiki.commitIfChanged('Reply in "Test"');
    t.app.services.facts.track("MEMORY.md", await t.app.services.wiki.pageChange(hash!, "MEMORY.md"));
    expect(fact("Window cleaner comes on 9 July, 8am").on_day).toBe("2032-07-09");

    // An afternoon check-in (new mail) doesn't bring it up; the next morning's does.
    const cfg = t.app.services.checkIn as unknown as { run(morning: boolean, tz: string): Promise<unknown> };
    t.fake.enqueue({ text: "Nothing urgent." });
    now = at("2032-07-01T15:05");
    await cfg.run(false, tz);
    expect(agentTexts(t.mainChatId).some((m) => m.includes("Window cleaner"))).toBe(false);
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2032-07-02T07:05")).toMatchObject({ ran: true, morning: true, ok: true });
    await tick("2032-07-02T09:00");
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("Window cleaner"))).toEqual([
      "Coming up, Friday 9 July: Window cleaner comes on 9 July, 8am",
    ]);
  }, 60_000);

  test("one hushed between the morning pass and 9:00 isn't said", async () => {
    now = at("2032-09-01T06:00");
    const id = add("Piano recital on 9 September", "2032-09-09");
    t.fake.enqueue({ text: "Nothing urgent." });
    await tick("2032-09-01T07:05");
    t.app.services.facts.hush(id);
    await tick("2032-09-01T09:00");
    expect(agentTexts(t.mainChatId).some((m) => m.includes("Piano recital"))).toBe(false);
  }, 60_000);

  test("a calendar's birthdays: only people the user has told about, once, together with the remembered one", async () => {
    now = at("2034-01-04T06:00");
    let reads = 0;
    const day = (d: string, summary: string, kind?: string) => {
      const midnight = new Date(at(`${d}T00:00`)).toISOString();
      return { summary, start: midnight, end: midnight, allDay: true, status: "confirmed", ...(kind ? { kind } : {}) };
    };
    const off = t.host.onEvent((e) => {
      if (e.type !== "mac.call") return;
      reads++;
      const text = JSON.stringify([
        day("2034-01-16", "Anna Miller’s 40th Birthday", "birthday"),
        day("2034-01-14", "Sam's birthday", "birthday"),
        // Nobody they've told the assistant about; not marked by the calendar; hushed.
        day("2034-01-15", "Victor Stranger's birthday", "birthday"),
        day("2034-01-15", "Anna Miller's birthday party"),
        day("2034-01-12", "Ines Duarte's birthday", "birthday"),
      ]);
      void t.host.call("mac.result", { callId: e.callId, text });
    });
    await t.host.call("mac.register", { tools: ["mac_calendar_events"] });
    writeFileSync(join(memory, "pages/anna.md"), "Anna: the user's sister\n- Lives in Leeds\n");
    const person = { type: "relationship", confidence: "high", quote: "", page: "MEMORY.md" } as const;
    t.app.services.facts.add({ ...person, text: "Ines Duarte is the user's neighbour" });
    const sam = add("Sam's birthday is on 14 January", "1990-01-14", { yearly: true });

    // There's no bullet for Ines's birthday: what the user said is kept with the calendars' own.
    const { chat } = await t.host.call("chats.create", { title: "Ines" });
    await tell(chat.id, "Don't bring up Ines's birthday, please.", [
      { type: "preference", confidence: "high", text: "No reminder for Ines", page: "MEMORY.md", hush: "Ines's birthday" },
    ]);

    const said = () => agentTexts(t.mainChatId).filter((m) => m.startsWith("Coming up") && /Anna|Stranger|Ines/.test(m));
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await tick("2034-01-04T07:05")).toMatchObject({ ran: true, morning: true, ok: true });
    expect(reads).toBe(1);
    expect(said()).toEqual([]);
    await tick("2034-01-04T09:00");
    const once = ["Coming up:\n- Saturday 14 January: Sam's birthday.\n- Monday 16 January: Anna Miller's birthday."];
    expect(said()).toEqual(once);
    expect(t.app.services.facts.get(sam)!.told_for).toBe("2034-01-14");

    t.fake.enqueue({ text: "Nothing urgent." });
    await tick("2034-01-05T07:05");
    await tick("2034-01-05T09:00");
    expect(said()).toEqual(once);

    // Set to ask before a calendar is read: never read on its own.
    await t.app.services.settings.file.update((d) => {
      d.connections = { ...d.connections, permissions: { apple_calendar: { read_events: "ask" } } };
    });
    const before = reads;
    t.fake.enqueue({ text: "Nothing urgent." });
    await tick("2034-01-06T07:05");
    expect(reads).toBe(before);
    off();
  }, 90_000);

  test("a calendar that can't be read at 9:00 doesn't lose the remembered date; nothing is said late at night", async () => {
    now = at("2035-01-04T06:00");
    const birthdays = (t.app.services.checkIn as unknown as { d: { birthdays: { comingUp(day: string): Promise<unknown[]> } } }).d
      .birthdays;
    const real = birthdays.comingUp;
    const id = add("Zoe's birthday is on 12 January", "1990-01-12", { yearly: true });
    const later = add("Boiler check on 15 January", "2035-01-15");
    const said = () => agentTexts(t.mainChatId).filter((m) => /Zoe|Boiler/.test(m));
    const calendar = { text: "Zoe Lane's birthday", day: "2035-01-12", facts: [id], also: [] };
    birthdays.comingUp = async () => [calendar];
    try {
      t.fake.enqueue({ text: `Nothing urgent.\nCovered: ${later}` });
      await tick("2035-01-04T07:05");
      await tick("2035-01-04T23:40");
      expect(said()).toEqual([]);
      t.fake.enqueue({ text: "Nothing urgent." });
      await tick("2035-01-05T07:05");
      birthdays.comingUp = async () => {
        throw new Error("the Mac is away");
      };
      await tick("2035-01-05T09:00");
      expect(said()).toHaveLength(1);
      expect(said()[0]).toContain("Friday 12 January: Zoe's birthday is on 12 January");
    } finally {
      birthdays.comingUp = real;
    }
  }, 60_000);

  test("a Mac opened only late in the evening: that morning pass says what's coming at once", async () => {
    now = at("2036-01-04T06:00");
    add("Yoga class starts on 12 January", "2036-01-12");
    t.fake.enqueue({ text: "Nothing urgent." });
    await tick("2036-01-04T21:35");
    expect(agentTexts(t.mainChatId).filter((m) => m.includes("Yoga"))).toHaveLength(1);
  }, 60_000);

  test("with the check-in off, nothing is mentioned", async () => {
    now = at("2032-06-01T06:00");
    add("Car insurance renews on 8 June", "2032-06-08");
    const settings = t.app.services.checkIn as unknown as { d: { settings(): { enabled: boolean } } };
    const real = settings.d.settings;
    settings.d.settings = () => ({ ...real(), enabled: false });
    try {
      expect(await tick("2032-06-01T07:05")).toEqual({ ran: false, reason: "disabled" });
    } finally {
      settings.d.settings = real;
    }
    expect(agentTexts(t.mainChatId).some((m) => m.includes("Car insurance"))).toBe(false);
  }, 30_000);
});
