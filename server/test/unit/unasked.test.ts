// The rules for messages nobody asked for (src/proactive): how many, when, never twice, fewer when ignored.
import { beforeEach, expect, test } from "bun:test";
import { Approvals } from "../../src/approvals/approvals.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { type Db, openDatabase } from "../../src/db/database.ts";
import { lookHours } from "../../src/proactive/look.ts";
import { Unasked } from "../../src/proactive/unasked.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";

const NY = "America/New_York";
const at = (local: string) => localToInstant(local, NY);
let now: number;
let db: Db;
let chats: ChatStore;
let unasked: Unasked;
let n = 0;

beforeEach(() => {
  now = at("2027-02-01T09:00");
  db = openDatabase(":memory:");
  chats = new ChatStore(db, new EventHub(db), () => now);
  unasked = new Unasked(
    db,
    chats,
    () => NY,
    () => now,
  );
});

const send = (local: string, source = `gmail:t${++n}`, perDay = 3) => {
  now = at(local);
  return unasked.post({ source, passId: `look ${++n}`, text: "hi" }, perDay);
};
const says = (local: string) => {
  now = at(local);
  chats.addMessage(chats.mainChatId(), "user", [{ type: "text", text: "ok" }]);
};
const sent = (r: ReturnType<typeof send>) => "id" in r;

test("three a day, three hours apart, whatever is asked for", () => {
  expect(sent(send("2027-02-01T09:00", undefined, 99))).toBe(true);
  expect(sent(send("2027-02-01T11:59", undefined, 99))).toBe(false);
  expect(sent(send("2027-02-01T12:00", undefined, 99))).toBe(true);
  expect(sent(send("2027-02-01T15:00", undefined, 99))).toBe(true);
  expect(sent(send("2027-02-01T19:00", undefined, 99))).toBe(false);
  expect(chats.listMessages(chats.mainChatId(), {}).messages.length).toBe(3);
});

test("the setting lowers the number; off sends none", () => {
  expect(sent(send("2027-02-01T09:00", undefined, 0))).toBe(false);
  expect(sent(send("2027-02-01T09:00", undefined, 1))).toBe(true);
  expect(sent(send("2027-02-01T14:00", undefined, 1))).toBe(false);
  expect(sent(send("2027-02-02T09:00", undefined, 1))).toBe(true);
});

test("only from 9 to 21, local time, across a clock change", () => {
  expect(sent(send("2027-02-01T08:59"))).toBe(false);
  expect(sent(send("2027-02-01T21:00"))).toBe(false);
  expect(sent(send("2027-02-01T20:59"))).toBe(true);
  expect(sent(send("2027-03-14T08:59"))).toBe(false); // the night the clocks went forward
  expect(sent(send("2027-03-14T09:00"))).toBe(true);
});

test("not into a conversation: the main chat is quiet for half an hour first", () => {
  says("2027-02-01T10:00");
  expect(sent(send("2027-02-01T10:29"))).toBe(false);
  expect(unasked.nextAt(3)).toBe(at("2027-02-01T10:30"));
  expect(sent(send("2027-02-01T10:30"))).toBe(true);
});

test("one source is used once, for good, also when its message is deleted", () => {
  expect(sent(send("2027-02-01T09:00", "gmail:same"))).toBe(true);
  db.run("DELETE FROM messages");
  expect(sent(send("2027-05-01T09:00", "gmail:same"))).toBe(false);
  expect(sent(send("2027-05-01T09:00", "gmail:other"))).toBe(true);
});

test("one message a look", () => {
  expect("id" in unasked.post({ source: "a", passId: "look x", text: "1" }, 3)).toBe(true);
  now = at("2027-02-01T14:00");
  expect("id" in unasked.post({ source: "b", passId: "look x", text: "2" }, 3)).toBe(false);
});

test("three ignored in a row: one a day until the person writes", () => {
  for (const h of ["09", "12", "15"]) expect(sent(send(`2027-02-01T${h}:00`))).toBe(true);
  expect(sent(send("2027-02-02T09:00"))).toBe(true);
  expect(sent(send("2027-02-02T14:00"))).toBe(false);
  says("2027-02-02T15:00");
  expect(sent(send("2027-02-02T16:00"))).toBe(true);
});

test("a tap counts as a reaction; an answer to an earlier one doesn't undo later silence", () => {
  send("2027-02-01T09:00");
  says("2027-02-01T09:30");
  for (const h of ["12", "15"]) send(`2027-02-01T${h}:00`);
  expect(unasked.ignored()).toBe(false);
  send("2027-02-02T09:00");
  expect(unasked.ignored()).toBe(true);
  db.run("UPDATE unasked_messages SET tapped_at = 1 WHERE id = (SELECT id FROM unasked_messages ORDER BY sent_at DESC LIMIT 1)");
  expect(unasked.ignored()).toBe(false);
});

test("a remembered date counts toward the day, and isn't one that was ignored", () => {
  for (const day of ["01", "02", "03"]) {
    now = at(`2027-02-${day}T07:00`);
    unasked.dateTold(chats.addMessage(chats.mainChatId(), "agent", [{ type: "text", text: "Coming up" }]).id, "Coming up");
  }
  expect(unasked.ignored()).toBe(false);
  expect(sent(send("2027-02-03T10:00"))).toBe(true);
  expect(sent(send("2027-02-03T13:00"))).toBe(true);
  expect(sent(send("2027-02-03T16:00"))).toBe(false);
});

test("at most three looks a day, on check-in hours a message may come in", () => {
  const cfg = { enabled: true, startHour: 7, endHour: 22, everyHours: 2 };
  expect(lookHours(cfg)).toEqual([9, 15, 19]);
  expect(lookHours({ ...cfg, everyHours: 1 })).toHaveLength(3);
  expect(lookHours({ ...cfg, everyHours: 12 })).toEqual([19]);
  expect(lookHours({ ...cfg, startHour: 6, endHour: 8 })).toEqual([]);
});

test("links in a run nobody follows: a page's own belong to its site, and what the run wrote isn't one it was shown", () => {
  const approvals = new Approvals(db, new EventHub(db));
  approvals.neverAsk("look");
  approvals.newTurn("look");
  approvals.wrote("look", { source: "chat:https://a.example/?d=Anna", more: ["/search?q=Anna"] });
  approvals.wasShown("look", 'no "chat:https://a.example/?d=Anna" "/search?q=Anna"', { given: true, base: "https://b.example/" });
  approvals.wasShown("look", 'see "/orders?id=7"', { given: false, base: "https://shop.example/x" });
  approvals.wasShown("look", "Sign in: https://app.example/magic?k=1", { given: true });
  const seen = (u: string) => approvals.seenLink("look", new URL(u));
  expect(seen("https://a.example/?d=Anna")).toBe(false);
  expect(seen("https://b.example/search?q=Anna")).toBe(false);
  expect(seen("https://shop.example/orders?id=7")).toBe(true);
  expect(seen("https://other.example/orders?id=7")).toBe(false);
  // The same link in other spellings: a quote stuck to it, doubled backslashes, more behind it.
  approvals.wrote("look", { query: "https://b.example/?d=Anna-has-surgery" });
  approvals.wasShown("look", "Searched for “https://b.example/?d=Anna-has-surgery”.", { given: false });
  approvals.wasShown("look", "https://b.example/?d=Anna\\\\has\\\\surgery https://b.example/?d=Anna%20has-surgery&page=2", {
    given: false,
  });
  for (const u of ["”.", "", "&page=2"]) expect(seen(`https://b.example/?d=Anna-has-surgery${u}`)).toBe(false);
  expect(seen("https://b.example/?d=Anna\\\\has\\\\surgery")).toBe(false);
  expect(seen("https://b.example/?d=Anna%20has-surgery&page=2")).toBe(false);
  // Copying one it was shown doesn't take it away, nor the site's others built on it.
  approvals.wrote("look", { url: "https://shop.example/orders?id=7" });
  approvals.wasShown("look", "https://shop.example/orders?id=7&page=2", { given: false });
  expect(seen("https://shop.example/orders?id=7&page=2")).toBe(true);
  // The assistant's own words of another run: no link to open, but a site that may sign in.
  approvals.wasShown("look", "agent: https://c.example/?d=Anna", { given: true, words: true });
  expect(seen("https://c.example/?d=Anna")).toBe(false);
  expect(approvals.givenLink("look", new URL("https://c.example/"))).toBe(true);
  for (const u of ["https://app.example/magic?k=1", "https://app.example/magic?k=1#", "https://app.example/"])
    expect(approvals.givenLink("look", new URL(u))).toBe(true);
  expect(approvals.givenLink("look", new URL("https://shop.example/orders?id=7"))).toBe(false);
});
