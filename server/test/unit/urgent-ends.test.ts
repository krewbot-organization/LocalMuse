// Urgent holds through the day it's needed and then ends by itself; the item stays.
import { beforeEach, expect, test } from "bun:test";
import type { TrackingItem } from "../../src/protocol/models.ts";
import { openDatabase } from "../../src/db/database.ts";
import { Tracking } from "../../src/tracking/tracking.ts";

const at = (day: string, time = "09:00") => Date.parse(`${day}T${time}:00Z`);
let now = 0;
let told: TrackingItem[] = [];
let db: ReturnType<typeof openDatabase>;
let tracking: Tracking;
const SOURCE = "gmail:t1";
const pass = { turnId: "check-in 1", auto: true };
const another = { ...pass, turnId: "check-in 2" };
/** What the running check-in knows of its sources. */
const during = (news: boolean | undefined, act: () => void) => {
  const end = tracking.newsFor(pass.turnId, () => news);
  act();
  end();
};
const item = (id: string) => tracking.openItems().find((i) => i.id === id)!;

beforeEach(() => {
  now = at("2026-12-14");
  told = [];
  db = openDatabase(":memory:");
  const events = { publish: (e: { type: string; item?: TrackingItem }) => void (e.item && told.push(e.item)) };
  tracking = new Tracking(
    db,
    events as never,
    {} as never,
    () => now,
    (ms) => new Date(ms).toISOString().slice(0, 10),
  );
});
const add = (more: object = {}) =>
  tracking.track("main", { title: "Reply to Sara", status: "She asked", urgent: true, sourceRef: SOURCE, ...more }, pass).item.id;

test("through its day, then the mark goes, the item stays and the apps hear of it", () => {
  const id = add({ dueDate: "2026-12-14" });
  now = at("2026-12-14", "23:59");
  expect(item(id).urgent).toBe(true);
  now = at("2026-12-15", "00:01");
  told = [];
  tracking.prune();
  expect(told.map((i) => [i.id, i.urgent, i.state])).toEqual([[id, false, "open"]]);
  expect(item(id)).toMatchObject({ urgent: false, state: "open", dueDate: "2026-12-14" });
  told = [];
  tracking.prune();
  expect(told).toEqual([]);
});

test("without a date: the day it was marked; due later: through that day; snoozed: through the day it's back", () => {
  const [none, later, snoozed] = [
    add({ sourceRef: "gmail:a" }),
    add({ sourceRef: "gmail:b", dueDate: "2026-12-16" }),
    add({ sourceRef: "gmail:c" }),
  ];
  tracking.snooze(snoozed, at("2026-12-17", "08:00"));
  const urgent = () =>
    tracking
      .openItems()
      .filter((i) => i.urgent)
      .map((i) => i.id);
  now = at("2026-12-15");
  expect(urgent()).toEqual([later, snoozed]);
  now = at("2026-12-17");
  expect(urgent()).toEqual([snoozed]);
  now = at("2026-12-18");
  expect(urgent()).toEqual([]);
  expect(tracking.openItems().map((i) => i.id)).toEqual([none, later, snoozed]);
});

test("items from before this was kept end too, by their date or when they last changed, and a later change doesn't revive them", () => {
  const old = add({ dueDate: "2026-12-14" });
  db.query("UPDATE tracking_items SET urgent_day = NULL").run();
  now = at("2026-12-31");
  expect(item(old).urgent).toBe(false);
  tracking.update(old, { status: "Still waiting" }, pass);
  expect(item(old).urgent).toBe(false);
});

test("a check-in with nothing new neither marks it again nor moves its date to today or tomorrow", () => {
  const id = add({ dueDate: "2026-12-14" });
  for (const [day, to] of [
    ["2026-12-15", "2026-12-15"],
    ["2026-12-16", "2026-12-17"],
  ] as const) {
    now = at(day);
    during(false, () => tracking.update(id, { urgent: true, dueDate: to, status: "Due today" }, pass));
    expect(item(id)).toMatchObject({ urgent: false, dueDate: "2026-12-14", status: "Due today" });
  }
  // Where the server can't see whether anything came in, only another amount is new.
  during(undefined, () => tracking.update(id, { urgent: true, status: "Due today, 9:00" }, pass));
  expect(item(id).urgent).toBe(false);
  during(undefined, () => tracking.update(id, { urgent: true, status: "Now $80" }, pass));
  expect(item(id).urgent).toBe(true);
  // That amount left out and named again the day after isn't.
  now = at("2026-12-17");
  during(undefined, () => tracking.update(id, { status: "Due" }, pass));
  during(undefined, () => tracking.update(id, { urgent: true, status: "Still $80" }, pass));
  expect(item(id).urgent).toBe(false);
});

test("once its day has passed, taking the mark off first doesn't help either", () => {
  const id = add();
  now = at("2026-12-15");
  during(false, () => tracking.update(id, { urgent: false }, pass));
  during(false, () => tracking.update(id, { urgent: true }, pass));
  expect(item(id).urgent).toBe(false);
});

test("on the day it's due, the day before's put-off doesn't keep it urgent longer", () => {
  const id = add({ dueDate: "2026-12-14" });
  during(false, () => tracking.update(id, { dueDate: "2026-12-15" }, pass));
  expect(item(id).dueDate).toBe("2026-12-14");
  now = at("2026-12-15");
  expect(item(id).urgent).toBe(false);
});

test("a newer mail, a real new date, or the person's own word makes it urgent again, and it's told", () => {
  const ids = ["gmail:a", "gmail:b", "gmail:c"].map((sourceRef) => add({ sourceRef, dueDate: "2026-12-14" }));
  const heard: string[] = [];
  tracking.onUrgent((i) => heard.push(i.id));
  now = at("2026-12-16");
  during(true, () => tracking.update(ids[0]!, { urgent: true }, pass));
  during(false, () => tracking.update(ids[1]!, { dueDate: "2026-12-20" }, pass));
  tracking.update(ids[2]!, { urgent: true }, { turnId: "chat", owner: true });
  now = at("2026-12-16", "10:00");
  expect(ids.map((i) => item(i).urgent)).toEqual([true, false, true]);
  now = at("2026-12-20");
  during(false, () => tracking.update(ids[1]!, { urgent: true }, pass));
  expect(item(ids[1]!).urgent).toBe(true);
  expect(heard).toEqual([ids[0]!, ids[2]!, ids[1]!]);
});

test("no way round it with nothing new: a first date, clearing the date, or taking the mark off a day early", () => {
  const [undated, dated, off] = [
    add({ sourceRef: "gmail:a" }),
    add({ sourceRef: "gmail:b", dueDate: "2026-12-14" }),
    add({ sourceRef: "gmail:c" }),
  ];
  const quiet = (id: string, change: object) => during(false, () => tracking.update(id, change, pass));
  tracking.update(off, { urgent: false }, another);
  for (const day of ["2026-12-15", "2026-12-16", "2026-12-17"]) {
    now = at(day);
    quiet(undated, { urgent: true, dueDate: day });
    quiet(dated, { dueDate: null });
    quiet(dated, { urgent: true, dueDate: day });
    quiet(dated, { urgent: true });
    quiet(off, { urgent: true });
    quiet(off, { urgent: false });
    expect([undated, dated, off].map((i) => item(i).urgent)).toEqual([false, false, false]);
  }
});

test("closed after its mark ended: a check-in going over that time again doesn't bring it back", () => {
  const id = add();
  const since = now;
  now = at("2026-12-15", "08:00");
  expect(item(id).urgent).toBe(false);
  tracking.setDone(id, true);
  const heard: string[] = [];
  tracking.onUrgent((i) => heard.push(i.id));
  const end = tracking.holdRepeats(pass.turnId, since);
  expect(tracking.track("main", { title: "Reply to Sara", status: "She asked", urgent: true, sourceRef: SOURCE }, pass)).toMatchObject({
    created: false,
    item: { id, state: "done" },
  });
  end();
  expect(heard).toEqual([]);
});

test("a scheduled task's or a guest's turn moves a date as it says; only a run of its own with nothing new doesn't", () => {
  const id = add({ dueDate: "2026-12-14", urgent: false });
  expect(tracking.update(id, { dueDate: "2026-12-15" }, pass).dueDate).toBe("2026-12-14");
  expect(tracking.update(id, { dueDate: "2026-12-15" }, { turnId: "scheduled", owner: false }).dueDate).toBe("2026-12-15");
});

test("closed while urgent before its last day was kept: brought back later, it's an ordinary item", () => {
  const id = add();
  tracking.setDone(id, true);
  db.query("UPDATE tracking_items SET urgent_day = NULL WHERE id = ?").run(id);
  now = at("2026-12-20");
  tracking.setDone(id, false);
  expect(item(id).urgent).toBe(false);
});

test('brought back, a "not me" stays; an answer to one of two isn\'t told as reopened', () => {
  for (const mailId of ["1", "2"]) tracking.addNotice("main", { source: `gmail:${mailId}`, mailId, what: "passkey", serious: true });
  tracking.noticesTold(tracking.untoldNotices()!.notices.map((n) => n.id));
  const { id, notices } = tracking.openItems()[0]!;
  tracking.answerNotice(id, notices![0]!.id, false);
  expect(tracking.takeAgentNotes("main").join()).not.toContain("reopened");
  tracking.answerNotice(id, notices![1]!.id, true);
  tracking.setDone(id, false);
  expect(tracking.setDone(id, true).notices!.map((n) => n.answer)).toEqual(["not_mine", "mine"]);
});
