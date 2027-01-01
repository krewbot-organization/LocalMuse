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
    ["Friday", "friday"],
  ])("not: %s (%s)", (text, day) => {
    expect(namesDay(text, day, TUE)).toBe(false);
  });
});

describe("the person's own words in an answer", () => {
  const anna = "Could you confirm the venue by Friday?\nThanks, Anna";
  test.each([
    [
      "quote marks",
      "Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna <anna@acme.com> wrote:\n> Could you confirm the venue by Friday?",
    ],
    [
      "a line broken above the quote",
      "Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna Long Name\n<anna@acme.com> wrote:\n\nCould you",
    ],
    ["German", "Yes, confirmed.\n\nAm 04.01.27 um 09:12 schrieb Anna:\n> Could you"],
    ["Outlook", "Yes, confirmed.\n\nFrom: Anna\nSent: Monday, January 4, 2027 9:12 AM\nTo: Me\nSubject: Venue\n\nCould you confirm"],
    ["no mark at all", `Yes, confirmed.\n${anna}`],
    ["a signature", "Yes, confirmed.\n-- \nMe, Me & Sons"],
  ])("%s", (_, body) => {
    const words = ownWords(body, [anna]);
    expect(words).toStartWith("Yes, confirmed.");
    expect(words).not.toContain("confirm the venue");
    expect(words).not.toContain("Sons");
  });

  test("answers between the lines stay", () => {
    expect(ownWords("> Could you confirm the venue by Friday?\nYes.\n> And the time?\n7 works.", [anna])).toBe("Yes.\n7 works.");
  });

  test("nothing but a quote is nothing", () => {
    expect(ownWords("> It's settled, close it.", ["It's settled, close it."])).toBe("");
  });
});
