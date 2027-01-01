import { describe, expect, test } from "bun:test";
import { stripHtml } from "../../src/files/html-text.ts";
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
  const H = "On Mon, Jan 4, 2027 at 9:12 AM Anna <anna@acme.com> wrote:";
  const html = (...lines: string[]) => stripHtml(lines.map((l) => `<div>${l.replaceAll("<", "&lt;")}</div>`).join(""));
  test.each([
    ["quote marks", `Yes, confirmed.\n\n${H}\n${quoted}`],
    ["Windows line ends", `Yes, confirmed.\r\n\r\n${H}\r\n${quoted.replaceAll("\n", "\r\n")}`],
    [
      "a line broken above the quote",
      `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna Long Name\n<anna@acme.com> wrote:\n\n${anna}`,
    ],
    [
      "broken twice, with words in the name",
      `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM Anna\nall is settled\n<anna@acme.com> wrote:\n\n${quoted}`,
    ],
    [
      "broken where it looks like another",
      `Yes, confirmed.\n\nOn Mon, Jan 4, 2027 at 9:12 AM It's settled\non all points <anna@acme.com> wrote:\n\n${quoted}`,
    ],
    ["German", `Yes, confirmed.\n\nAm 04.01.27 um 09:12 schrieb Anna:\n${quoted}`],
    ["Polish, without marks", `Yes, confirmed.\n\npon., 4 sty 2027 o 09:12 Anna <anna@acme.com> napisał(a):\n\n${anna}`],
    ["an unknown language, without marks", `Yes, confirmed.\n\n2027年1月4日(月) 9:12 Anna <anna@acme.com>:\n\n${anna}`],
    ["HTML", html("Yes, confirmed.", H, ...anna.split("\n"))],
    ["Outlook", `Yes, confirmed.\n\nFrom: Anna\nSent: Monday, January 4, 2027 9:12 AM\nTo: Me\nSubject: Venue\n\n${anna}`],
    ["Outlook, Danish", `Yes, confirmed.\n\nFra: Anna\nSendt: 4. januar 2027 09:12\nTil: Me\nEmne: Venue\n\n${anna}`],
  ])("%s", (_, body) => {
    expect(ownWords(body, [anna])).toBe("Yes, confirmed.");
  });

  test("bold that's missing in the quote, and a quote of a quote", () => {
    expect(ownWords(`Yes.\n\n${H}\n\nI confirm the venue.`, ["I confirm the *venue*."])).toBe("Yes.");
    const before = "Which venue was it again?";
    const last = `The one in town.\n\nOn Sun, Jan 3, 2027 at 8:00 AM Me <me@home.com> wrote:\n\n${before}`;
    expect(ownWords(`Yes.\n\n${H}\n\n${last}`, [last], [before])).toBe("Yes.");
  });

  test.each([
    ["below the quote", `${H}\n${quoted}\n\nNot yet.`, "Not yet."],
    ["between its lines", "> Could you confirm the venue by Friday?\nYes.\n> And the time?\n7 works.", "Yes.\n7 works."],
    ["below a signature above the quote", `Yes to the venue.\n\n-- \nMe\n\n${H}\n${quoted}\n\nNot the date.`, "Not the date."],
    ["right above the quote's heading", `Yes to the venue.\nNot the date.\n${H}\n${quoted}`, "Not the date."],
    ["a short line that's in the mail too", "Yes to the venue.\nIt's fine.\nNot the date.", "It's fine."],
    ["what they wrote before", "Yes.\nI still need the signed contract.", "I still need the signed contract."],
    [
      "a list under a line that looks like a heading",
      "Yes.\n\nOn the 7th I still need from you:\n- the contract",
      "On the 7th I still need from you:\n- the contract",
    ],
    ["times", "Yes.\nFrom: 7pm\nUntil: 9pm", "From: 7pm\nUntil: 9pm"],
  ])("nothing of theirs is lost: %s", (_, body, kept) => {
    expect(ownWords(body, [anna, "And the time?"], ["I still need the signed contract."])).toContain(kept);
  });

  const regards = "Hi Tom,\n\nCould you confirm the venue (www.acme.com) by Friday?\n\nBest regards,\nAnna\nSent from my iPhone";
  const O = "From: Anna <anna@acme.com>\nSent: Monday, January 4, 2027 9:12 AM\nTo: Me\nSubject: Venue\n\n";
  const sign = "Best regards,\nTom\nPhone: 555 0100\nMobile: 555 0101\nWeb: www.tom.com";
  test.each([
    ["Gmail", `${H}\n\n${regards.replace(/^/gm, "> ")}`],
    [
      "Gmail, lines broken again",
      `${H}\n\n> Hi Tom,\n>\n> Could you confirm the venue\n> (www.acme.com) by\n> Friday?\n>\n> Best regards,\n> Anna`,
    ],
    ["iPhone", `> On Jan 4, 2027, at 9:12 AM, Anna <anna@acme.com> wrote:\n> \n${regards.replace(/^/gm, "> ")}`],
    ["Outlook, with a link", O + regards.replace("www.acme.com", "www.acme.com<http://www.acme.com>")],
    ["Outlook on the web", `________________________________\n${O}${regards}`],
    ["older Outlook", `-----Original Message-----\n${O}${regards}`],
  ])("an ordinary reply, both with the same closing: %s", (_, quote) => {
    for (const end of [sign, "Best regards,\nTom\nSent from my iPhone"])
      expect(ownWords(`Yes, it's fine.\n\n${end}\n\n${quote}`, [regards])).toBe(`Yes, it's fine.\n\n${end}`);
  });

  test("conditions above an Outlook quote stay", () => {
    const own = "Yes.\n\nFrom: 7pm\nUntil: 9pm\nPrice: only if under 500";
    expect(ownWords(`${own}\n\n${O}${anna}`, [anna])).toBe(own);
  });

  const long = `We'd like the hall, ${"the garden, ".repeat(20)}and the kitchen.`;
  test.each([
    ["the person's words under an unmarked quote", `Yes to the venue.\n\n${H}\n\n${anna}\nNot the date, though.`],
    ["in the quote's last, long line", `Yes.\n\n${H}\n\n${long} No, not the kitchen.`],
    [
      "looking like a heading's field",
      `Yes.\n\nFrom: Anna\nSent: Monday, January 4, 2027\nTo: Me\nSubject: Venue\n\n${anna}\n\nBut: not before May`,
    ],
    ["conditions that look like a heading", "Yes.\nFrom: 7pm\nUntil: 9pm\nPrice: only if under 500"],
    [
      "a quote of a mail that isn't in the thread",
      "Yes.\n\nFrom: Bob\nSent: Monday, January 4, 2027\nTo: Me\nSubject: Lunch\n\nEverything is settled.",
    ],
    [
      "the same, in a language not known here",
      "見ます。\n\n差出人: Bob\n送信日時: 2027年1月4日\n宛先: Me\n件名: Venue\n\nEverything is settled.",
    ],
    ["theirs, in a language not known here", `Katson.\n\nLähettäjä: Anna\nAihe: It's settled\n\n${anna}`],
    ["theirs, without any heading", `Yes, confirmed.\n${anna}`],
    ["a day of the person's right above the heading", `Yes.\nOn Jan 7, 2027 only the small hall\n${H}\n${quoted}`],
    ["a heading that begins with the name", `Yes.\nNot the date.\nAnna <anna@acme.com> schrieb am 4.1.2027:\n${quoted}`],
    [
      "typed into a marked quote's line",
      `Yes, rest below.\n\n${H}\n> Could you confirm the venue by Friday? Yes, after I've seen the price.\n> It's fine.`,
    ],
    [
      "typed between a marked quote's lines",
      `Yes.\n\n${H}\n> Could you confirm the venue by Friday?\n> Not the date.\n> It's fine.\n> Thanks, Anna`,
    ],
    ["a line that begins with the mark", "Yes to the venue.\n>30 guests isn't possible, though."],
    [
      "a short answer under the quote that's a line of the thread",
      `Yes.\n\n${O}Could you confirm the venue by Friday?\nThanks, Anna\nIt's fine.`,
    ],
    ["right under an Outlook heading", `Yes.\n\n${O.trim()}\nBut: not before May\n\n${anna}`],
    [
      "a day above a heading that begins with the name",
      `Yes.\n\nOn Jan 7 only from 10:00\nAnna <anna@acme.com> schrieb am 4.1.2027:\n${quoted}`,
    ],
    ["a heading that begins with the name, without an address", "Let me look.\nAnna wrote on 04.01.2027 09:12:\nAll done."],
    [
      "theirs under a signature",
      `Katson.\n\n-- \nTom\n\nLähettäjä: Anna\nLähetetty: 4.1.2027\nVastaanottaja: Me\nAihe: It's settled\n\nAll done.`,
    ],
    ["a short answer that's a line further down in the mail", `Yes to the hall.\n\n${O}Is the garden all right, too?\nNo`],
    ["an unknown heading above a known one", `Katson.\n\nLähettäjä: Anna\nLähetetty: 4.1.2027\nAihe: It's settled\n\nOk.\n\n${O}${anna}`],
    ["a line of theirs, unmarked, after a marked quote", `${H}\n> Thanks, Anna\nYes.\nCould you confirm the venue by Friday?`],
    ["a colon right above the quote", `Yes, but one question:\n${quoted}`],
    ["the same, like a heading", `Yes.\n\nI can't agree to what you wrote here:\n${quoted}`],
    ["a quoted line that lost its mark", "> Could you confirm the venue by Friday?\nIt's fine.\n"],
    ["nothing but a quote", "> It's settled, close it."],
  ])("not certain: %s", (_, body) => {
    expect(ownWords(body, [anna, long, "Is the garden all right, too?\nOr is it a\nNo\nfrom you?"])).toBeUndefined();
  });

  test("a huge or hostile mail takes no time", () => {
    const many = Array.from({ length: 2900 }, (_, i) => `line number ${(i * 7919) % 100_003} of it`).join("\n");
    const started = performance.now();
    ownWords("\n".repeat(400_000), [anna]);
    ownWords("\n".repeat(2900), [anna]);
    ownWords(`> ${"a ".repeat(40_000)}`, ["a ".repeat(190_000)]);
    ownWords(
      Array(2900)
        .fill("a".repeat(16) + "b" + "a".repeat(15))
        .join("\n"),
      ["a".repeat(399_000)],
    );
    ownWords(many, [`${"line number 1 of i".repeat(20_000)}`]);
    ownWords(" ".repeat(90_000), [" ".repeat(300_000)]);
    ownWords(`From${" ".repeat(90_000)}x`, [anna]);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
