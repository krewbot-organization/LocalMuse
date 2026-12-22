// The after-chat memory pass's checks (design §7, decided 2026-12-02): what it reads, which facts it keeps, and how
// a bullet lands on a page.
import { describe, expect, test } from "bun:test";
import {
  addBullet,
  checkFacts,
  endOf,
  freePage,
  namedPages,
  parseFacts,
  removeBullet,
  replaceBullet,
  said,
  untilDay,
} from "../../src/memory/pass.ts";
import { bulletChanges, struckText } from "../../src/memory/facts.ts";
import type { Message } from "../../src/protocol/models.ts";

const msg = (id: string, author: Message["author"], text: string, status: Message["status"] = "complete"): Message =>
  ({ id, chatId: "c", author, createdAt: 0, status, parts: [{ type: "text", text }] }) as Message;

describe("what the pass reads", () => {
  test("the user's messages and the agent's replies to them; never a scheduled run's reply or a system note", () => {
    const out = said([
      msg("1", "system", "Scheduled: check the weather"),
      msg("2", "agent", "It will rain in Milan"),
      msg("3", "user", "My sister Anna lives in Milan"),
      msg("4", "agent", "Noted: Anna is in Milan"),
      msg("5", "system", "From a friend: Anna moved to Rome"),
      msg("6", "agent", "Your friend says Anna moved"),
      msg("7", "user", "half", "streaming"),
      msg("8", "agent", "still writing", "streaming"),
    ]);
    expect(out.map((m) => m.id)).toEqual(["3", "4", "7"]);
  });
});

describe("which facts are kept", () => {
  const messages = [
    { id: "m1", author: "user", text: "My sister Anna is a nurse in   Milan" },
    { id: "m2", author: "agent", text: "Got it. The page you opened says Anna moved to Rome." },
  ];
  const fact = (o: Record<string, unknown>) => ({
    type: "relationship",
    confidence: "high",
    text: "Anna is the user's sister, a nurse in Milan",
    quote: "my sister anna is a nurse in milan",
    message_id: "m1",
    page: "pages/anna.md",
    ...o,
  });

  test("a fact whose quote is in the message it cites (spacing and case aside) is kept", () => {
    expect(checkFacts([fact({})], messages)).toHaveLength(1);
  });

  test("an invented quote, another message's, an unknown message, SOUL.md, a path outside pages/ or a bad type are dropped", () => {
    const bad = [
      fact({ quote: "Anna moved to Rome" }),
      fact({ message_id: "m2" }),
      // The agent's reply is never a source: it can echo a page or a mail.
      fact({ message_id: "m2", quote: "Anna moved to Rome" }),
      fact({ message_id: "nope" }),
      fact({ page: "SOUL.md" }),
      fact({ page: "pages/../SOUL.md" }),
      fact({ page: "pages/Anna.md" }),
      fact({ page: "/etc/passwd" }),
      fact({ type: "gossip" }),
      fact({ confidence: "sure" }),
      fact({ text: "" }),
      fact({ quote: "" }),
      "not an object",
      null,
    ];
    expect(checkFacts(bad, messages)).toEqual([]);
  });

  test("the model's answer: the JSON array in it, or nothing", () => {
    expect(parseFacts('Here you go:\n[{"a":1}]\nDone')).toEqual([{ a: 1 }]);
    expect(parseFacts("no facts")).toEqual([]);
    expect(parseFacts("[not json")).toEqual([]);
  });
});

describe("bullets on a page", () => {
  test("a new bullet goes before the Feed heading, so the Feed's interests stay together", () => {
    const page = "# MEMORY.md\n\nWhat I know.\n\n- Vegetarian\n\n## Feed\n- robots\n";
    expect(addBullet(page, "Lives in Milan")).toBe("# MEMORY.md\n\nWhat I know.\n\n- Vegetarian\n- Lives in Milan\n\n## Feed\n- robots\n");
    expect(addBullet("# USER.md\n\nWho you are.\n", "Called Fla")).toBe("# USER.md\n\nWho you are.\n\n- Called Fla\n");
  });

  test("a replaced bullet keeps its place, its text taken as is; a bullet that's gone gives undefined", () => {
    expect(replaceBullet("x\n- Drinks tea\n- Runs\n", "Drinks tea", "Drinks green tea")).toBe("x\n- Drinks green tea\n- Runs\n");
    expect(replaceBullet("- Rent 900\n", "Rent 900", "Rent $& $1 950")).toBe("- Rent $& $1 950\n");
    expect(replaceBullet("x\n- Runs\n", "Drinks tea", "Drinks green tea")).toBeUndefined();
  });

  test("a bullet only moved (regrouped, reordered) is neither removed nor added", () => {
    const change = { added: ["## Family", "- Anna is a nurse", "- New one"], removed: ["- Anna is a nurse", "- Gone"] };
    expect(bulletChanges(change)).toEqual({ added: ["New one"], removed: ["Gone"] });
  });

  test("a new page whose slug another person has gets -2; the same person, even as a # heading, keeps the page", () => {
    const pages: Record<string, string> = { "pages/marco.md": "# Marco\n\n- A friend\n", "pages/marco-2.md": "Marco B: a client\n" };
    const text = (p: string) => pages[p] ?? "";
    expect(freePage("pages/marco.md", "Marco: a friend from school", text)).toBe("pages/marco.md");
    expect(freePage("pages/marco.md", "Marco B: a client", text)).toBe("pages/marco-2.md");
    expect(freePage("pages/marco.md", "Marco R: the plumber", text)).toBe("pages/marco-3.md");
    expect(freePage("pages/lea.md", "Lea: a cousin", text)).toBe("pages/lea.md");
  });
});

describe("dates, replaced lines and the pages a conversation names", () => {
  test("a message carries the time it was sent, for the dates it gives", () => {
    const m = { ...msg("1", "user", "The car's service is due in March"), createdAt: Date.parse("2031-01-07T10:00:00Z") };
    expect(said([m])[0]!.at).toBe(Date.parse("2031-01-07T10:00:00Z"));
  });

  test("an end date before the day it was said is a wrong year: the fact is kept without it", () => {
    const at = Date.parse("2031-01-07T10:00:00Z");
    const messages = [{ id: "m1", author: "user", text: "The boat licence runs out on 9 November this year", at }];
    const fact = (until: string) => ({
      type: "event",
      confidence: "high",
      text: "Boat licence runs out on 9 November",
      quote: "The boat licence runs out on 9 November this year",
      message_id: "m1",
      page: "MEMORY.md",
      until,
    });
    expect(checkFacts([fact("2030-11-09")], messages, "Europe/Rome")[0]!.until).toBeUndefined();
    expect(checkFacts([fact("2031-11-09")], messages, "Europe/Rome")[0]!.until).toBe("2031-11-09");
  });

  test("a day ends at midnight in the user's time zone, not the server's", () => {
    const end = endOf("2031-11-09", "America/New_York")!;
    expect(new Date(end).toISOString()).toBe("2031-11-10T04:59:59.999Z");
    expect(untilDay(end, "America/New_York")).toBe("2031-11-09");
    expect(endOf("2031-02-30", "UTC")).toBeNull();
  });

  test("a day that isn't a real one is dropped", () => {
    const messages = [{ id: "m1", author: "user", text: "It's on the thirty-first" }];
    const f = { type: "event", confidence: "high", text: "Something", quote: "the thirty-first", message_id: "m1", page: "MEMORY.md" };
    const out = checkFacts(
      [
        { ...f, on: "2031-04-31", until: "2031-13-01" },
        { ...f, on: "2031-05-31" },
      ],
      messages,
    );
    expect(out.map((x) => [x.on, x.until])).toEqual([
      [undefined, undefined],
      ["2031-05-31", undefined],
    ]);
  });

  test("a struck-through line is never a fact of its own", () => {
    expect(struckText("~~Lives in Oldtown~~ (moved in May)")).toBe("Lives in Oldtown");
    expect(struckText("Lives in Newtown")).toBeUndefined();
    const messages = [{ id: "m1", author: "user", text: "I moved to Newtown" }];
    const f = { type: "fact", confidence: "high", quote: "I moved to Newtown", message_id: "m1", page: "USER.md" };
    expect(
      checkFacts(
        [
          { ...f, text: "~~Lives in Oldtown~~ (moved)" },
          { ...f, text: "Lives in Newtown" },
        ],
        messages,
      ),
    ).toHaveLength(1);
  });

  test("a first line that starts with the page's own slug names the same page, not a new -2", () => {
    const pages: Record<string, string> = { "pages/chess-club.md": "Chess club: the user plays on Tuesdays\n\n- Meets in the library\n" };
    const text = (p: string) => pages[p] ?? "";
    expect(freePage("pages/chess-club.md", "chess-club: Chess club: the user is its treasurer", text)).toBe("pages/chess-club.md");
    expect(freePage("pages/chess-club.md", "Chess-Club: a team the user coaches", text)).toBe("pages/chess-club.md");
    expect(freePage("pages/chess-club.md", "Chess club B: another club", text)).toBe("pages/chess-club-2.md");
    // The usual first line, "<Name>: <summary>. Also: <names>", is still the same page.
    const marco = (p: string) => (p === "pages/marco.md" ? "Marco: a colleague from work. Also: Marc\n" : "");
    expect(freePage("pages/marco.md", "Marco: colleague at the office. Also: Marc", marco)).toBe("pages/marco.md");
  });

  test("the pages a conversation names: by name, other name, slug or a word of a longer name; most named first", () => {
    const pages = [
      { page: "pages/chess-club.md", slug: "chess-club", title: "Chess club: the user plays on Tuesdays" },
      { page: "pages/ines.md", slug: "ines", title: "Ines: the user's cousin. Also: Nessa" },
      { page: "pages/bob.md", slug: "bob", title: "Bob: a neighbour" },
      { page: "pages/garden.md", slug: "garden", title: "Garden: the allotment" },
    ];
    expect(namedPages(pages, [{ text: "Nessa says the club moved. Nessa, again." }])).toEqual(["pages/ines.md", "pages/chess-club.md"]);
    expect(namedPages(pages, [{ text: "Bobby is here" }])).toEqual([]);
  });

  test("a bullet taken off a page; undefined when it isn't there", () => {
    expect(removeBullet("x\n- Old\n- Keep\n", "Old")).toBe("x\n- Keep\n");
    expect(removeBullet("x\n- Keep\n", "Old")).toBeUndefined();
  });
});
