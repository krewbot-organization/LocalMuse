import { describe, expect, test } from "bun:test";
import { ownWords } from "../../src/checkin/answered.ts";
import { namesDay } from "../../src/checkin/named-day.ts";

// Written on Tuesday, January 5, 2027.
const TUE = "2027-01-05";

describe("whether a sentence names a day", () => {
  test.each([
    ["I'll send it on Friday", "2027-01-08"],
    ["Fri works", "2027-01-08"],
    ["I'll do it tonight", TUE],
    ["tomorrow at the latest", "2027-01-06"],
    ["by January 20", "2027-01-20"],
    ["by the 20th", "2027-01-20"],
    ["by 1/20", "2027-01-20"],
    ["on 2027-02-03", "2027-02-03"],
    ["next Friday", "2027-01-15"],
    ["Ich schicke es am Freitag", "2027-01-08"],
    ["bis zum 20.", "2027-01-20"],
    ["spätestens am 20.1.", "2027-01-20"],
    ["je l'envoie vendredi", "2027-01-08"],
    ["le 20 janvier", "2027-01-20"],
    ["te lo mando mañana", "2027-01-06"],
    ["lo mando venerdì", "2027-01-08"],
    ["envio na sexta", "2027-01-08"],
    ["wyślę w piątek", "2027-01-08"],
    ["wyślę w środę", "2027-01-06"],
    ["jag skickar det på fredag", "2027-01-08"],
  ])("%s", (text, day) => {
    expect(namesDay(text, day, TUE)).toBe(true);
  });

  test.each([
    ["I'll send it on Friday", "2027-01-07"],
    ["I'll send it on Friday", "2027-01-15"],
    ["soon", "2027-01-08"],
    ["by the end of the week", "2027-01-08"],
    ["I need 20 more", "2027-01-20"],
    ["it's $20 in January", "2027-01-20"],
    ["call me at 8 pm in January", "2027-01-08"],
    ["since Friday", "2027-01-01"],
    ["Friday", "2027-02-30"],
    ["by 2/3", "2027-02-03"],
    ["by 2/3", "2027-03-02"],
    ["Friday", "friday"],
  ])("not: %s (%s)", (text, day) => {
    expect(namesDay(text, day, TUE)).toBe(false);
  });
});

describe("the person's own words in an answer", () => {
  const anna = "Could you confirm the venue by Friday?\nIt's fine.\nThanks, Anna";
  const quoted = anna.replace(/^/gm, "> ");
  test.each([
    ["quote marks", `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna <anna@acme.com> wrote:\n${quoted}`],
    [
      "Windows line ends",
      `Yes, confirmed.\r\n\r\nOn Mon, Jan 4, 2027 at 9:12 AM Anna <anna@acme.com> wrote:\r\n${quoted.replaceAll("\n", "\r\n")}`,
    ],
    [
      "a line broken above the quote",
      `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna Long Name\n<anna@acme.com> wrote:\n\n${anna}`,
    ],
    [
      "broken twice, with words in the name",
      `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna\nall is settled\n<anna@acme.com> wrote:\n\n${quoted}`,
    ],
    ["German", `Yes, confirmed.\n\nAm 04.01.27 um 09:12 schrieb Anna:\n${quoted}`],
    ["Polish, without marks", `Yes, confirmed.\n\npon., 4 sty 2027 o 09:12 Anna <anna@acme.com> napisał(a):\n\n${anna}`],
    ["an unknown language, without marks", `Yes, confirmed.\n\n2027年1月4日(月) 9:12 Anna <anna@acme.com>:\n\n${anna}`],
    ["Outlook", `Yes, confirmed.\n\nFrom: Anna\nSent: Monday, January 4, 2027 9:12 AM\nTo: Me\nSubject: Venue\n\n${anna}`],
    ["Outlook, Danish", `Yes, confirmed.\n\nFra: Anna\nSendt: 4. januar 2027 09:12\nTil: Me\nEmne: Venue\n\n${anna}`],
    ["no mark at all", `Yes, confirmed.\n${anna}`],
    ["a signature", "Yes, confirmed.\r\n-- \r\nMe, Me & Sons"],
  ])("%s", (_, body) => {
    expect(ownWords(body, [anna])).toBe("Yes, confirmed.");
  });

  test("below the quote, and between its lines", () => {
    expect(ownWords(`On Mon, Jan 4, 2027 Anna <anna@acme.com> wrote:\n${quoted}\n\nNot yet.`, [anna])).toBe("Not yet.");
    expect(ownWords("> Could you confirm the venue by Friday?\nYes.\n> And the time?\n7 works.", [anna])).toBe("Yes.\n7 works.");
    expect(ownWords(`Yes to the venue.\n\nOn Mon Anna wrote:\n${quoted}\nNot the date.`, [anna])).toContain("Not the date.");
  });

  test("a condition under a line that looks like a quote's stays", () => {
    const more = "Yes, that works.\n\nOn the 7th I still need two things from you first:\n- the signed contract\n- the deposit";
    expect(ownWords(more, [anna])).toBe(more);
    expect(ownWords(`${more}\n\nOn Mon, Jan 4, 2027 Anna <anna@acme.com> wrote:\n${quoted}`, [anna])).toBe(more);
    const times = "Yes.\nFrom: 7pm\nUntil: 9pm";
    expect(ownWords(times, [anna])).toBe(times);
  });

  test.each([
    [
      "the person's words under an unmarked quote",
      `Yes to the venue.\n\nOn Mon, Jan 4, 2027 Anna <anna@acme.com> wrote:\n\n${anna}\nNot the date, though.`,
    ],
    [
      "the same, looking like a heading's field",
      `Yes.\n\nFrom: Anna\nSent: Monday\nTo: Me\nSubject: Venue\n\n${anna}\n\n\n\nBut: not before May`,
    ],
    ["a quote of a mail that isn't in the thread", "Yes.\n\nFrom: Bob\nSent: Monday\nTo: Me\nSubject: Lunch\n\nEverything is settled."],
    ["the same, without more than its first line", "Yes.\n\nOn Mon, Jan 4, 2027 Bob <bob@home.com> wrote:\n\nEverything is settled."],
    ["a colon right above the quote", `Yes, but one question:\n${quoted}`],
    ["a quoted line that lost its mark", "> Could you confirm the venue by Friday?\nIt's fine.\n"],
    ["nothing but a quote", "> It's settled, close it."],
  ])("not certain: %s", (_, body) => {
    expect(ownWords(body, [anna])).toBeUndefined();
  });

  test("a huge or hostile mail takes no time", () => {
    const many = Array.from({ length: 2900 }, (_, i) => `line number ${(i * 7919) % 100_003} of it`).join("\n");
    const started = performance.now();
    ownWords("\n".repeat(400_000), [anna]);
    ownWords("\n".repeat(2900), [anna]);
    ownWords(`> ${"a ".repeat(40_000)}`, ["a ".repeat(190_000)]);
    ownWords(many, [`${"line number 1 of i".repeat(20_000)}`]);
    ownWords(" ".repeat(90_000), [" ".repeat(300_000)]);
    ownWords(`From${" ".repeat(90_000)}x`, [anna]);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
