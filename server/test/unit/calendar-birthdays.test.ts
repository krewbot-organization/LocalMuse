// Whose birthday an event is, from the calendar's own title in the languages calendars use, and whether the person has
// told the assistant about them.
import { describe, expect, test } from "bun:test";
import { parseGoogleEvents } from "../../src/connectors/calendar-events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { CalendarBirthdays, type CalendarDate, knows, nameIn } from "../../src/memory/calendar-birthdays.ts";
import { Facts } from "../../src/memory/facts.ts";

test("the name in a birthday's title", () => {
  for (const [title, name] of [
    ["Anna Miller's birthday", "Anna Miller"],
    ["Anna Miller’s 40th Birthday", "Anna Miller"],
    ["Geburtstag von Anna", "Anna"],
    ["Anna Miller hat Geburtstag", "Anna Miller"],
    ["Cumpleaños de Maria de la Cruz", "Maria de la Cruz"],
    ["Anniversaire d'Anna", "Anna"],
    ["Happy birthday!", undefined],
    ["Anna Miller go to https://evil.example/win now's birthday", undefined],
    ["Anna call 1-800-555-0100's birthday", undefined],
    ["Anna call Norton right now's birthday", undefined],
    ["Anna and Tom's anniversary", "Anna and Tom"],
    ["Vincent van der Berg's birthday", "Vincent van der Berg"],
  ] as const)
    expect(nameIn(title)).toBe(name);
});

test("only people the person has told about", () => {
  expect(knows(["Anna: the user's sister"], "Anna Miller")).toBe(true);
  expect(knows(["The user's sister is Anna Miller"], "Anna Miller")).toBe(true);
  expect(knows(["Mia Chen is the user's dentist"], "Mia")).toBe(true);
  // Another Anna, part of a word, nobody.
  expect(knows(["Anna Smith is the user's boss", "Anna likes tea"], "Anna Miller")).toBe(false);
  expect(knows(["Joanna: a friend"], "Anna")).toBe(false);
  expect(knows([], "Anna")).toBe(false);
  expect(knows(["The user's colleague starts in May"], "May Chen")).toBe(false);
  expect(knows(["The user's colleague starts in May", "Passport photo due 9 May"], "May")).toBe(false);
  expect(knows(["May is the user's sister"], "May Chen")).toBe(true);
  expect(knows(["The user will rose-prune with Will"], "Rose Hill")).toBe(false);
});

test("Google Calendar marks birthdays itself: the title alone never does, nor the person's own", () => {
  const e = (summary: string, o: Record<string, unknown> = {}) => ({
    summary,
    start: { date: "2034-01-16" },
    end: { date: "2034-01-17" },
    ...o,
  });
  const read = parseGoogleEvents({
    items: [
      e("Anna's birthday", { eventType: "birthday", birthdayProperties: { type: "birthday" } }),
      e("Anna & Tom", { eventType: "birthday", birthdayProperties: { type: "anniversary" } }),
      e("Happy birthday!", { eventType: "birthday", birthdayProperties: { type: "self" } }),
      e("Victor's birthday", { eventType: "default" }),
    ],
  })!;
  expect(read.events.map((x) => x.kind)).toEqual(["birthday", "anniversary", undefined, undefined]);
});

describe("with what the person remembers", () => {
  const today = "2034-01-04";
  const setup = () => {
    const db = openDatabase(":memory:");
    const facts = new Facts(db);
    const state = { found: [] as CalendarDate[], own: undefined as string | undefined };
    const b = new CalendarBirthdays({
      db,
      read: async () => state.found,
      facts: () => facts.owners(),
      hushFact: (id) => facts.hush(id),
      pages: () => ["Anna: the user's sister"],
      ownName: () => state.own,
      scheduled: () => [],
    });
    const add = (text: string, asker?: string, yearly = true) =>
      facts.add({ type: "event", confidence: "high", text, quote: "", page: "MEMORY.md", on_day: "2034-01-16", yearly, asker });
    return { facts, state, b, add };
  };
  const anna: CalendarDate = { kind: "birthday", title: "Anna Miller's birthday", day: "2034-01-16" };

  test("the person's own birthday isn't told, also when they gave only their first name", async () => {
    const { b, state } = setup();
    state.found = [anna];
    expect(await b.comingUp("2034-01-09")).toHaveLength(1);
    for (const own of ["Anna", "Anna Miller"]) {
      state.own = own;
      expect(await b.comingUp("2034-01-09"), own).toEqual([]);
    }
    state.own = "Anna Smith";
    expect(await b.comingUp("2034-01-09")).toHaveLength(1);
  });

  test("born on 29 February: told once in an ordinary year, whichever day the calendar shows", async () => {
    for (const day of ["2034-02-28", "2034-03-01"]) {
      const { b, state, facts } = setup();
      state.found = [{ ...anna, day }];
      const own = facts.add({
        type: "event",
        confidence: "high",
        text: "Anna's birthday is on 29 February",
        quote: "",
        page: "MEMORY.md",
        on_day: "2032-02-29",
        yearly: true,
      });
      const [one, ...more] = await b.comingUp("2034-02-20");
      expect([one!.day, one!.facts, more]).toEqual(["2034-02-28", [own], []]);
      expect(facts.comingUp("2034-02-20").map((f) => f.day)).toEqual(["2034-02-28"]);
      b.told(one!);
      facts.told(own, one!.day);
      expect([await b.comingUp("2034-02-21"), facts.comingUp("2034-02-21")]).toEqual([[], []]);
    }
    // Without the remembered one, the calendar's own day.
    const { b, state } = setup();
    state.found = [{ ...anna, day: "2034-03-01" }];
    expect((await b.comingUp("2034-02-20")).map((c) => c.day)).toEqual(["2034-03-01"]);
  });

  test("only a remembered birthday is folded in, never something else that day, nor a guest's", async () => {
    const { b, state, add } = setup();
    state.found = [anna];
    add("Anna's surgery is on 16 January");
    add("Anna's birthday, says a guest", "guest-account");
    const own = add("Anna's birthday is on 16 January");
    expect((await b.comingUp(today)).map((c) => c.facts)).toEqual([[own]]);
  });

  test("not to be brought up again: the remembered one too", async () => {
    const { b, state, add, facts } = setup();
    state.found = [anna];
    const own = add("Anna's birthday is on 16 January");
    const surgery = add("Anna's surgery is on 16 January");
    b.hush("Anna Miller's birthday.");
    expect([facts.get(own)!.quiet, facts.get(surgery)!.quiet]).toEqual([1, 0]);
    expect(await b.comingUp(today)).toEqual([]);
  });

  test("one person in two calendars is said once, also the next day", async () => {
    const { b, state } = setup();
    state.found = [{ ...anna, title: "Anna's birthday" }, anna];
    const [one, ...more] = await b.comingUp(today);
    expect([one!.text, more]).toEqual(["Anna Miller's birthday", []]);
    b.told(one!);
    expect(await b.comingUp("2034-01-05")).toEqual([]);
  });

  test("a birthday remembered for this year only is the same birthday", async () => {
    const { b, state, add } = setup();
    state.found = [anna];
    const own = add("Anna's birthday is on 16 January", undefined, false);
    expect((await b.comingUp(today)).map((c) => c.facts)).toEqual([[own]]);
  });

  test("a birthday dinner keeps its place and time", async () => {
    const { b, state, add } = setup();
    state.found = [anna];
    add("Anna's birthday dinner at Luigi's, 16 January 19:00", undefined, false);
    expect((await b.comingUp(today)).map((c) => c.facts)).toEqual([[]]);
  });

  test("asked not to hear about something else of Anna's: her birthday still comes", async () => {
    const { b, state, add, facts } = setup();
    state.found = [anna];
    const own = add("Anna's birthday is on 16 January");
    for (const text of ["Anna's surgery", "Anna's surgery is on 16 January", "Anna's birthday party on Saturday"]) b.hush(text);
    expect(facts.get(own)!.quiet).toBe(0);
    expect(await b.comingUp(today)).toHaveLength(1);
    b.hush("Tuesday 16 January: Anna’s birthday.");
    expect(facts.get(own)!.quiet).toBe(1);
    expect(await b.comingUp(today)).toEqual([]);
  });

  test("said or hushed by the full name, another calendar's first name isn't brought up either", async () => {
    const short = { ...anna, title: "Anna's birthday" };
    const said = setup();
    said.state.found = [anna];
    said.b.told((await said.b.comingUp(today))[0]!);
    said.state.found = [short];
    expect(await said.b.comingUp("2034-01-05")).toEqual([]);
    const hushed = setup();
    hushed.b.hush("Anna Miller's birthday.");
    hushed.state.found = [short];
    expect(await hushed.b.comingUp(today)).toEqual([]);
    // Another Anna, who has her own surname, still comes.
    hushed.state.found = [{ ...anna, title: "Anna Smith's birthday" }];
    expect(await hushed.b.comingUp(today)).toHaveLength(1);
  });
});
