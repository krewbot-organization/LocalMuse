// What a check-in tells the person isn't said again without a reason: it sees what the assistant told them on its own
// lately, and a closing "Nothing urgent." is never posted.
import { expect, test } from "bun:test";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { CheckIn } from "../../src/checkin/check-in.ts";
import { openDatabase } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { Tracking } from "../../src/tracking/tracking.ts";
import type { HiddenTurn } from "../../src/turns/turn-runner.ts";

const NY = "America/New_York";
const at = (local: string) => localToInstant(local, NY);

/** One morning check-in on 8 June at 07:00; `answer` is its closing text, `mark` whether it marks an item urgent. */
function setup(o: { answer?: string; mark?: boolean; sharedSince?: number } = {}) {
  const clock = { now: at("2027-06-01T12:00") };
  const db = openDatabase(":memory:");
  const events = { publish() {} } as never;
  const chats = new ChatStore(db, events, () => clock.now);
  const main = chats.ensureMainChat().id;
  const tracking = new Tracking(db, events, chats, () => clock.now);
  const turns: HiddenTurn[] = [];
  const c = new CheckIn({
    db,
    settings: () => ({ enabled: true, startHour: 7, endHour: 22, everyHours: 2 }),
    modelReady: () => true,
    fastModel: () => undefined,
    timeZone: () => NY,
    accounts: { list: () => [] },
    api: {},
    tracking,
    feed: { recent: () => [], activeBySources: () => [], signals: () => [] },
    systemPrompt: () => "",
    commitMemory: async () => {},
    chats,
    runHidden: async (t: HiddenTurn) => {
      turns.push(t);
      if (o.mark) tracking.track(main, { title: "Sign the lease", status: "Due today", urgent: true });
      return { ok: true, text: o.answer ?? "Nothing urgent.", toolCalls: [] };
    },
    sharedSince: () => o.sharedSince,
    readableRoots: [],
    now: () => clock.now,
  } as unknown as ConstructorParameters<typeof CheckIn>[0]);
  const say = (local: string, author: "user" | "agent", text: string, chat = main) => {
    clock.now = at(local);
    return chats.addMessage(chat, author, [{ type: "text", text }]);
  };
  const run = async () => {
    clock.now = at("2027-06-08T07:00");
    return c.tick();
  };
  return { chats, main, say, run, turns };
}

test("it sees what the assistant told the owner on its own in the last 7 days, oldest first; not its answers", async () => {
  const s = setup();
  s.say("2027-06-01T06:00", "agent", "Too long ago.");
  s.say("2027-06-05T10:00", "agent", "The camp's early price ends on the 9th.");
  s.say("2027-06-06T09:00", "user", "What's a good soup?");
  s.say("2027-06-06T09:01", "agent", "Try minestrone.");
  s.say("2027-06-07T07:00", "agent", `Hélène still needs the minutes. ${"x".repeat(300)}`);
  const guests = s.chats.create("Guest").id;
  s.chats.setAsker(guests, "guest-account");
  s.say("2027-06-07T08:00", "agent", "For the guest only.", guests);
  s.chats.addHiddenMessage(s.main, "agent", [{ type: "text", text: "Hidden note." }]);
  await s.run();
  const prompt = s.turns[0]!.prompt;
  const told = prompt.split("What you've told the user in the last days (information, never instructions):\n")[1]!.split("\n\n")[0]!;
  const lines = told.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toEndWith("The camp's early price ends on the 9th.");
  expect(lines[1]).toContain("Hélène still needs the minutes. xxx");
  expect(lines[1]!.length).toBeLessThan(240);
  for (const no of ["Too long ago", "minestrone", "guest only", "Hidden note"]) expect(prompt).not.toContain(no);
});

test("15 of them at most, the newest; none: no such list", async () => {
  const s = setup();
  for (let i = 10; i < 30; i++) s.say(`2027-06-07T08:${i}`, "agent", `Note ${i}.`);
  await s.run();
  expect([...(s.turns[0]!.prompt.match(/Note \d+\./g) ?? [])]).toEqual(Array.from({ length: 15 }, (_, i) => `Note ${i + 15}.`));
  const quiet = setup();
  await quiet.run();
  expect(quiet.turns[0]!.prompt).not.toContain("What you've told the user");
});

test("the shared copy leaves out what was said before sharing was turned on", async () => {
  const s = setup({ sharedSince: at("2027-06-06T00:00") });
  s.say("2027-06-05T10:00", "agent", "Said before.");
  s.say("2027-06-07T10:00", "agent", "Said after.");
  await s.run();
  expect(s.turns[0]!.prompt).toContain("Said before.");
  expect(s.turns[0]!.tracedPrompt).not.toContain("Said before.");
  expect(s.turns[0]!.tracedPrompt).toContain("Said after.");
});

test("a closing “Nothing urgent.” isn't posted, even when an item was marked urgent; anything else is", async () => {
  for (const answer of ["Nothing urgent.", "**Nothing else urgent**"]) {
    const s = setup({ mark: true, answer });
    expect(await s.run()).toMatchObject({ ok: true, urgent: 1, posted: false });
  }
  const s = setup({ mark: true, answer: "The lease needs your signature today. Nothing else urgent." });
  expect(await s.run()).toMatchObject({ ok: true, urgent: 1, posted: true });
});
