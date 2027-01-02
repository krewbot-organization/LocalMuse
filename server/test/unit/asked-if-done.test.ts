// What the logs keep of closing by itself: counts only, never a title or a name.
import { afterAll, expect, spyOn, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { Promises } from "../../src/promises/promises.ts";
import { Tracking } from "../../src/tracking/tracking.ts";

const was = process.env.KREWBOT_LOG;
process.env.KREWBOT_LOG = "info";
const out = spyOn(console, "log").mockImplementation(() => {});
afterAll(() => {
  out.mockRestore();
  if (was === undefined) delete process.env.KREWBOT_LOG;
  else process.env.KREWBOT_LOG = was;
});
const lines = () => {
  const said = out.mock.calls.map((c) => String(c[0]).replace(/^\S+ INFO +/, ""));
  out.mockClear();
  return said;
};
const now = Date.parse("2027-01-05T09:00:00Z");
const today = (ms = now) => new Date(ms).toISOString().slice(0, 10);

test("a To-do: asked, then closed; closed by itself, then brought back; nothing for any other", () => {
  const tracking = new Tracking(openDatabase(":memory:"), { publish() {} } as never, {} as never, () => now, today);
  const add = (title: string) => tracking.track("main", { title, status: "Anna waits" }, { turnId: "x", auto: true }).item.id;
  const on = today();
  const [asked, closed, moved, plain] = [add("Confirm the venue"), add("Send the photos"), add("Call Bob"), add("Buy milk")];
  lines();
  tracking.noteAnswer(asked!, now, { on, maybe: true });
  tracking.setDone(asked!, true);
  expect(lines()).toEqual(['[tracking] asked if done {"of":"to-do","then":"done"}']);
  tracking.noteAnswer(closed!, now, { on });
  expect(lines()).toEqual([]);
  tracking.setDone(closed!, false);
  expect(lines()).toEqual(['[tracking] closed by itself {"of":"to-do","then":"brought back"}']);
  // Closed by the person, whatever was answered before.
  tracking.noteAnswer(moved!, now, { on, by: "2027-01-08" });
  for (const id of [moved!, plain!]) for (const done of [true, false]) tracking.setDone(id, done);
  expect(lines()).toEqual([]);
  // A later answer settles what was asked: not the person's doing.
  tracking.noteAnswer(plain!, now, { on, maybe: true });
  tracking.noteAnswer(plain!, now, { on });
  expect(lines()).toEqual([]);
});

test("a promise the same", () => {
  const promises = new Promises(openDatabase(":memory:"), () => now, today);
  const add = (what: string) =>
    promises.add({ by: "person", who: "Anna", address: "a@x.com", what, day: "2027-01-08", quote: what, writtenAt: now, from: "mail", sourceRef: "gmail:t", mailId: what })!; // prettier-ignore
  const [asked, closed] = [add("Send the photos"), add("Call Bob")];
  lines();
  promises.maybeDone(asked);
  expect(promises.asking()).toBe(1);
  promises.setState(asked, "removed");
  expect(promises.asking()).toBe(0);
  promises.setState(closed, "done", "I called Bob.");
  promises.setState(closed, "open");
  expect(lines()).toEqual([
    '[promises] asked if done {"of":"promise","then":"removed"}',
    '[promises] closed by itself {"of":"promise","then":"brought back"}',
  ]);
});

test("what the chat said of promises, and what the person answered: numbers only", () => {
  const promises = new Promises(openDatabase(":memory:"), () => now, today);
  const add = (by: "person" | "other", what: string) =>
    promises.add({ by, who: "Anna", address: "a@x.com", what, day: "2027-01-05", quote: what, writtenAt: now, from: "mail", sourceRef: "gmail:t", mailId: what })!; // prettier-ignore
  const [photos, bank, key, plain] = [
    add("person", "Send the photos"),
    add("person", "Call the bank"),
    add("other", "Return the key"),
    add("person", "Buy milk"),
  ];
  lines();
  promises.asked([photos, bank], true);
  promises.asked([key], true);
  // Something came about it: nothing was said.
  promises.asked([plain]);
  expect(lines()).toEqual(['[promises] asked about promises {"own":2,"others":0}', '[promises] asked about promises {"own":0,"others":1}']);
  promises.setState(photos, "done");
  promises.setState(key, "removed");
  // By a mail, or without having been asked.
  promises.setState(bank, "done", "I called the bank.");
  promises.setState(plain, "done");
  expect(lines()).toEqual([
    '[promises] answered about a promise {"of":"own","then":"done"}',
    '[promises] answered about a promise {"of":"others","then":"removed"}',
  ]);
});
