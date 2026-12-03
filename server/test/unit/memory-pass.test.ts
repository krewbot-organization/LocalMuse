// The after-chat memory pass's checks (design §7, decided 2026-12-02): what it reads, which facts it keeps, and how
// a bullet lands on a page.
import { describe, expect, test } from "bun:test";
import { addBullet, checkFacts, freePage, parseFacts, replaceBullet, said } from "../../src/memory/pass.ts";
import { bulletChanges } from "../../src/memory/facts.ts";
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
