// The server's own reading of a mail's words (core/said.ts): a To-do closes by itself only when they wrote one thing.
import { expect, test } from "bun:test";
import { mentions, onlyThanks, sentencesIn } from "../../src/core/said.ts";

test.each([
  ["Could you confirm the lights?", 1],
  ["Hi Max,\n\nCould you confirm the lights?\n\nThanks!\nBest regards\nAnna Smith", 1],
  ["Passt dir der 12. um 10 Uhr?\nViele Grüße\nAnna", 1],
  ["Is 3.50 each fine?", 1],
  ["Could you confirm whether the lights for the party on Saturday evening\nare fine with you?", 1],
  ["Could you confirm the lights?\n\nSent from my iPhone", 1],
  ["Passt es dir?\nVon meinem iPhone gesendet", 1],
  ["Could you confirm the lights… and the guest list…", 2],
  ["Could you confirm the lights?\nSent from my office yesterday.", 2],
  ["Great, thanks!", 0],
  ["Could you confirm the lights? And please send me the guest list.", 2],
  ["Please confirm the lights\nAlso send me the guest list", 2],
  ["Please confirm the lights; send me the guest list", 2],
  ["Hi Max\nCall Bob", 2],
  ["Hey, call Bob", 1],
  ["Your order is 12. Call Bob.", 2],
  ["確認してください。リストも送ってください。", 2],
])("%j says %d things", (text, n) => {
  expect(sentencesIn(text, "Anna Smith <anna@acme.com>")).toBe(n);
});

test("a name of it, not its verb or filler", () => {
  expect(mentions("The lights are fine", "Confirm the lights")).toBe(true);
  expect(mentions("Yes, that works for me, I'll confirm", "Confirm the lights")).toBe(false);
  expect(onlyThanks("Ok, thanks!")).toBe(true);
  expect(onlyThanks("Ok, send it")).toBe(false);
});
