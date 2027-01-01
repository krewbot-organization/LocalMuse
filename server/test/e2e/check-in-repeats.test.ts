// The model decides what's urgent, the server whether it was already said: a repeat is neither posted nor alerted.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
let now = 0;
let t: TestServer;
let box: FakeMailbox;
let alerts: string[] = [];
let bodies: string[] = [];
beforeEach(async () => {
  now = localToInstant("2026-11-09T06:30", tz);
  alerts = [];
  bodies = [];
  t = await startTestServer({ clock: () => now });
  box = new FakeMailbox("me@example.com");
  connectFakeMailbox(t, box);
  t.app.services.events.subscribe(
    (e) => void (e.type === "alert" && (alerts.push((e as { title: string }).title), bodies.push((e as { body: string }).body))),
  );
}, 30_000);
afterEach(async () => {
  await t?.stop();
}, 30_000);

type Input = { title?: string; status?: string; urgent?: boolean; dueDate?: string | null; sourceRef?: string; id?: string };
const LEASE: Input = {
  title: "Sign the garage lease for Robin",
  status: "The landlord waits for it: €120 a month",
  urgent: true,
  sourceRef: "gmail:t1",
};
/** A check-in in which the model makes these To-do calls; what was posted and alerted in it. */
async function checkIn(local: string, ...calls: Input[]) {
  now = localToInstant(local, tz);
  const [before, rang] = [(await posts()).length, alerts.length];
  t.fake.reset();
  t.fake.enqueue(
    { tools: calls.map((input) => ({ name: `mcp__krewbot__${input.id ? "update_tracking" : "track"}`, input })) },
    { text: "Urgent: everything on the list." },
  );
  expect(await t.app.services.checkIn.tick()).toMatchObject({ ran: true, ok: true });
  return { said: (await posts()).slice(before), alerts: alerts.slice(rang) };
}
const posts = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.filter((m) => m.author === "agent").map(textOf);
const mail = (id: string) =>
  box.deliver({
    id,
    threadId: "t1",
    from: "Lee <lee@example.com>",
    to: "me@example.com",
    subject: "Lease",
    date: "Mon, 9 Nov 2026 12:40 -0500",
    body: ".",
  });
const only = () => t.app.services.tracking.openItems()[0]!.id;

test("said once; marked urgent again later, with nothing new: no message and no alert", async () => {
  const first = await checkIn("2026-11-09T07:05", LEASE);
  expect(first).toEqual({ said: ["Sign the garage lease for Robin. The landlord waits for it: €120 a month"], alerts: [LEASE.title!] });
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false });
  expect(await checkIn("2026-11-11T07:05", { id: only(), urgent: true, dueDate: "2026-11-11" })).toEqual({ said: [], alerts: [] });
  // Overdue is no reason either.
  await checkIn("2026-11-12T07:05", { id: only(), urgent: false });
  expect(await checkIn("2026-11-13T07:05", { id: only(), urgent: true })).toEqual({ said: [], alerts: [] });
}, 90_000);

test("an old item beside a new one: only the new one is said, whatever the model writes", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  const { said } = await checkIn("2026-11-10T07:05", {
    title: "Reply to Mark",
    status: "He asks about Friday",
    urgent: true,
    sourceRef: "gmail:t2",
  });
  expect(said).toEqual(["Reply to Mark. He asks about Friday"]);
}, 90_000);

test("a newer mail that changed the date or the amount: said again; one that changed neither: not", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-20" });
  const again = async (day: string, change: Input) => {
    await checkIn(`2026-11-${day}T07:05`, { id: only(), urgent: false });
    mail(`m${day}`);
    return (await checkIn(`2026-11-${day}T09:05`, { id: only(), urgent: true, ...change })).said.length;
  };
  expect(await again("10", {})).toBe(0);
  expect(await again("11", { dueDate: "2026-11-12" })).toBe(1);
  expect(await again("14", { status: "The landlord now wants €150 a month" })).toBe(1);
}, 90_000);

test("still urgent, and a newer mail changes the amount: said, with an alert; the next check-in is quiet about it", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  mail("m1");
  const more = { id: only(), status: "The landlord now wants €150 a month" };
  const line = "Sign the garage lease for Robin. The landlord now wants €150 a month";
  expect((await checkIn("2026-11-09T09:05", more)).said).toEqual([line]);
  expect(bodies.at(-1)).toBe("The landlord now wants €150 a month");
  mail("m2");
  expect((await checkIn("2026-11-09T11:05", more)).said).toEqual([]);
}, 90_000);

test("no newer mail: a date the model sets by itself is no news", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  expect(await checkIn("2026-11-10T07:05", { id: only(), dueDate: "2026-11-10" })).toEqual({ said: [], alerts: [] });
}, 90_000);

test("the model's own sentence about an item is sent, only its own", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  const old = only();
  now = localToInstant("2026-11-10T07:05", tz);
  t.fake.reset();
  const added = { title: "Reply to Mark", status: "He asks about Friday", urgent: true, sourceRef: "gmail:t2" };
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__track", input: added }] }, (req) => {
    const id = /\[(T\d+)\]/.exec(req.toolResults[0]!.text)![1];
    return { text: `${old}: The lease is still open.\n- ${id}: Mark wants to know if Friday works: tell him by noon.` };
  });
  await t.app.services.checkIn.tick();
  expect((await posts()).slice(1)).toEqual(["Mark wants to know if Friday works: tell him by noon."]);
}, 90_000);

/** A check-in that writes this closing message, after these To-do calls. */
async function closing(local: string, text: string, ...calls: Input[]) {
  now = localToInstant(local, tz);
  const [before, rang] = [(await posts()).length, alerts.length];
  t.fake.reset();
  if (calls.length) t.fake.enqueue({ tools: calls.map((input) => ({ name: "mcp__krewbot__update_tracking", input })) }, { text });
  else t.fake.enqueue({ text });
  expect(await t.app.services.checkIn.tick()).toMatchObject({ ran: true, ok: true });
  return { said: (await posts()).slice(before), alerts: alerts.slice(rang) };
}

test("a line about an item that's due counts, also when it isn't marked urgent; one about a later item doesn't", async () => {
  await checkIn("2026-11-09T07:05", { title: "Send the consent form", status: "The school needs it", dueDate: "2026-11-10" });
  const form = only();
  t.app.services.tracking.track(t.mainChatId, { title: "Pay the gas bill", status: "€65", dueDate: "2026-11-27" });
  const gas = t.app.services.tracking.openItems().find((i) => i.id !== form)!.id;
  const text = `Nothing urgent in the mail.\n${form}: The school needs the consent form today.\n${gas}: The gas bill is fine until the 27th.`;
  expect(await closing("2026-11-10T07:05", text)).toEqual({
    said: ["The school needs the consent form today."],
    alerts: ["Send the consent form"],
  });
  expect(t.app.services.tracking.get(form).urgent).toBe(true);
  expect(t.app.services.tracking.get(gas).urgent).toBe(false);
  mail("m1");
  expect((await closing("2026-11-10T09:05", text)).said).toEqual([]);
}, 90_000);

test("overdue and moved to today: silent when nothing came in, said when a newer mail may have given the date", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-09" });
  const moved = (dueDate: string) => ({ id: only(), dueDate, status: "Lee still takes it today" });
  expect((await closing("2026-11-10T07:05", "Done.", moved("2026-11-10"))).said).toEqual([]);
  mail("m1");
  expect((await closing("2026-11-11T07:05", "Done.", { ...moved("2026-11-11"), urgent: true })).said).toHaveLength(1);
  mail("m2");
  expect((await closing("2026-11-11T09:05", "Done.")).said).toEqual([]);
}, 90_000);

test("a line doesn't bring back an item the model took off urgent, and 'Nothing urgent' isn't a line", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-10" });
  const id = only();
  expect((await closing("2026-11-10T07:05", `${id}: Already handled.`, { id, urgent: false })).said).toEqual([]);
  t.app.services.tracking.track(t.mainChatId, { title: "Water the plants", status: "Today", dueDate: "2026-11-11" });
  const plants = t.app.services.tracking.openItems().find((i) => i.id !== id)!.id;
  expect((await closing("2026-11-11T07:05", `${plants}: Nothing urgent.`)).said).toEqual([]);
}, 90_000);

test("three urgent at once, by the short numbers the model sees: one message with its three sentences", async () => {
  t.app.services.tracking.track(t.mainChatId, { title: "Return the books", status: "Due next week", dueDate: "2026-11-17" });
  now = localToInstant("2026-11-09T07:05", tz);
  t.fake.reset();
  const titles = ["Confirm Luna's vet visit", "Upload the visa photo", "Power cut at home"];
  const tools = titles.map((title, i) => ({
    name: "mcp__krewbot__track",
    input: { title, status: "Today", urgent: true, sourceRef: `gmail:n${i}` },
  }));
  t.fake.enqueue({ tools }, (req) => {
    const id = (i: number) => /\[(T\d+)\]/.exec(req.toolResults[i]!.text)![1];
    return {
      text: `Three today.\n\n${id(0)}: Luna can come at 12:30.\n\n**${id(1)}**: The visa needs a photo.\n- ${id(2)}: No power from 10:00.\nT9: Nobody.`,
    };
  });
  await t.app.services.checkIn.tick();
  expect(await posts()).toEqual(["- Luna can come at 12:30.\n- The visa needs a photo.\n- No power from 10:00."]);
  expect(alerts.toSorted()).toEqual(titles.toSorted());
}, 90_000);

test("the numbers hold for the check-in's own turn only", () => {
  const { tracking } = t.app.services;
  const { item } = tracking.track(t.mainChatId, { title: "Call Mom", status: "Today" });
  const end = tracking.numberFor("pass");
  expect(tracking.shownId(item.id, "pass")).toBe("T1");
  expect(tracking.shownId(item.id, "chat")).toBe(item.id);
  expect(tracking.meantId("t1", "pass")).toBe(item.id);
  expect(tracking.meantId("T1", "chat")).toBe("T1");
  expect(tracking.meantId("T2", "pass")).toBe("T2");
  end();
  expect(tracking.meantId("T1", "pass")).toBe("T1");
});

test("a watch told of it in its own words, after the item was added: not said", async () => {
  const camp = {
    title: "Decide on the spring camp",
    status: "Sunny Trails $340 until Monday, then $380, 3 spots left; Riverside $395",
    dueDate: "2026-11-16",
  };
  await checkIn("2026-11-09T07:05", camp);
  now += 60_000;
  t.app.services.chats.addMessage(t.mainChatId, "agent", [
    { type: "text", text: "Both camps answered. Sunny Trails: $340 until Monday, $380 after that, 3 spots left. Riverside: $395." },
  ]);
  expect(await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).toEqual({ said: [], alerts: [] });
}, 90_000);

test("a coming date told with the same amount and time isn't word of an item to act on", async () => {
  await checkIn("2026-11-09T07:05", { title: "Pay the theatre tickets for Friday", status: "€120, by 18:00", dueDate: "2026-11-20" });
  now += 60_000;
  t.app.services.chats.addMessage(t.mainChatId, "agent", [
    { type: "text", text: "Coming up, Friday 20 November: theatre at 18:00, the tickets for Friday cost €120 to pay." },
  ]);
  const { alerts: got } = await checkIn("2026-11-10T07:05", { id: only(), urgent: true });
  expect(got).toEqual(["Pay the theatre tickets for Friday"]);
}, 90_000);

test("alike isn't the same: a new mail thread is a new item", async () => {
  await checkIn("2026-11-09T07:05", {
    title: "Pay the October rent for Harbour Street",
    status: "€900",
    urgent: true,
    sourceRef: "gmail:t1",
  });
  const november = { title: "Pay the November rent for Harbour Street", status: "€900", urgent: true, sourceRef: "gmail:t2" };
  expect((await checkIn("2026-12-08T07:05", november)).alerts).toEqual([november.title]);
}, 90_000);

test("news noted by one check-in is said by the next one that marks it urgent", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-20" });
  mail("m1");
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false, dueDate: "2026-11-13" });
  expect((await checkIn("2026-11-11T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
}, 90_000);

test("done, then a newer mail moves the deadline: added again, it's said", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-12" });
  await t.host.call("tracking.setDone", { id: only(), done: true });
  mail("m1");
  expect((await checkIn("2026-11-10T07:05", { ...LEASE, dueDate: "2026-11-13" })).said).toHaveLength(1);
}, 90_000);

test("the amount comes in a second call of the same check-in: judged at the end", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false });
  mail("m1");
  const { said } = await checkIn(
    "2026-11-11T07:05",
    { id: only(), urgent: true },
    { id: only(), status: "The landlord now wants €150 a month" },
  );
  expect(said).toEqual(["Sign the garage lease for Robin. The landlord now wants €150 a month"]);
}, 90_000);

test("an item without a source whose title is short isn't repeated", async () => {
  await checkIn("2026-11-09T07:05", { title: "Call Mom", status: "She waits for it", urgent: true });
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false });
  expect(await checkIn("2026-11-11T07:05", { id: only(), urgent: true })).toEqual({ said: [], alerts: [] });
}, 90_000);

test("an item without a source, still urgent, put off by the model every day: said once", async () => {
  await checkIn("2026-11-09T07:05", { title: "Call Mom", status: "She waits for it", urgent: true, dueDate: "2026-11-09" });
  expect((await checkIn("2026-11-10T07:05", { id: only(), dueDate: "2026-11-10" })).said).toEqual([]);
  expect((await checkIn("2026-11-11T07:05", { id: only(), dueDate: "2026-11-11" })).said).toEqual([]);
}, 90_000);

test("a failed check-in that alerted also says it, and the next one doesn't again", async () => {
  now = localToInstant("2026-11-09T07:05", tz);
  const run = t.app.services.turns.runHidden;
  t.app.services.turns.runHidden = async (h) => {
    t.app.services.tracking.track(t.mainChatId, LEASE as never, { turnId: h.passId });
    return { ok: false, text: "", error: "down", toolCalls: [] };
  };
  expect(await t.app.services.checkIn.tick()).toMatchObject({ ok: false, posted: true });
  t.app.services.turns.runHidden = run;
  expect(alerts).toEqual([LEASE.title!]);
  expect(await posts()).toHaveLength(1);
  expect((await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).said).toEqual([]);
}, 90_000);

test("an item of another chat is said there; one marked in a chat meanwhile isn't said by the check-in", async () => {
  const side = (await t.host.call("chats.create", {})).chat.id;
  const { item } = t.app.services.tracking.track(side, { title: "Return the keys", status: "Lee waits for them", sourceRef: "gmail:t5" });
  now = localToInstant("2026-11-09T07:05", tz);
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__update_tracking", input: { id: item.id, urgent: true } }] }, () => {
    t.app.services.tracking.track(side, { title: "Call the school", status: "Today", urgent: true });
    return { text: `${item.id}: Your doctor wrote. Lee waits for the keys.` };
  });
  expect(await t.app.services.checkIn.tick()).toMatchObject({ ok: true, posted: true });
  expect(await posts()).toEqual([]);
  expect((await t.host.call("messages.list", { chatId: side })).messages.map(textOf)).toEqual(["Return the keys. Lee waits for them"]);
}, 90_000);

test("snoozed by the person: neither alerted nor said", async () => {
  await checkIn("2026-11-09T07:05", { title: "Call Mom", status: "She waits for it" });
  t.app.services.tracking.snooze(only(), localToInstant("2026-11-12T08:00", tz));
  expect(await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).toEqual({ said: [], alerts: [] });
  // Once the snooze is over it's said, though nothing else happened.
  expect(await checkIn("2026-11-12T09:05", { id: only(), status: "She waits" })).toEqual({
    said: ["Call Mom. She waits"],
    alerts: ["Call Mom"],
  });
}, 90_000);

test("a watch told of it the day before, and it's due today: said", async () => {
  await checkIn("2026-11-09T07:05", {
    title: "Sort the clash",
    status: "Paolo 14:00 overlaps the car inspection 14:30",
    dueDate: "2026-11-10",
  });
  now += 60_000;
  t.app.services.chats.addMessage(t.mainChatId, "agent", [
    { type: "text", text: "Tomorrow the car inspection at 14:30 overlaps Paolo at 14:00: a clash." },
  ]);
  expect((await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
}, 90_000);

test("two alike, a watch told of one: the other is said", async () => {
  const trip = (who: string, source: string) => ({
    title: `Pay the ski trip deposit for school, for ${who}`,
    status: "€40 now, €60 in March",
    sourceRef: source,
  });
  await checkIn("2026-11-09T07:05", trip("Robin", "gmail:t1"), trip("Marlon", "gmail:t2"));
  now += 60_000;
  t.app.services.chats.addMessage(t.mainChatId, "agent", [
    { type: "text", text: "The school wrote: the ski trip deposit for Robin is €40 now and €60 in March." },
  ]);
  const [robin, marlon] = ["Robin", "Marlon"].map((w) => t.app.services.tracking.openItems().find((i) => i.title.includes(w))!.id);
  const { alerts } = await checkIn("2026-11-10T07:05", { id: robin, urgent: true }, { id: marlon, urgent: true });
  expect(alerts).toEqual([trip("Marlon", "").title]);
}, 90_000);

test("two alike, told by a check-in of one, since done: the other is said", async () => {
  const trip = (who: string, source: string) => ({
    title: `Pay the ski trip deposit for ${who}`,
    status: "€40 before 17:00 Friday",
    sourceRef: source,
  });
  await checkIn("2026-11-09T07:05", { ...trip("Leo", "gmail:t1"), urgent: true }, trip("Mia", "gmail:t2"));
  const [leo, mia] = ["Leo", "Mia"].map((w) => t.app.services.tracking.openItems().find((i) => i.title.includes(w))!.id);
  await t.host.call("tracking.setDone", { id: leo!, done: true });
  expect((await checkIn("2026-11-11T07:05", { id: mia, urgent: true })).alerts).toEqual([trip("Mia", "").title]);
}, 90_000);

test("due today, and another mail gives until later that week: said on the new day too", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-10" });
  await checkIn("2026-11-10T07:05", { id: only(), dueDate: "2026-11-13" });
  expect((await checkIn("2026-11-13T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
}, 90_000);

test("never told, a newer mail in its thread gives until tomorrow: said now and tomorrow", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, urgent: false, dueDate: "2026-11-10" });
  mail("m1");
  expect((await checkIn("2026-11-10T07:05", { id: only(), urgent: true, dueDate: "2026-11-11" })).said).toHaveLength(1);
  expect((await checkIn("2026-11-11T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
}, 90_000);

test("a newer mail in an old thread asks for something else: said", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  await t.host.call("tracking.setDone", { id: only(), done: true });
  mail("m1");
  const papers = { title: "Send Lee the insurance papers", status: "He needs them for the lease", urgent: true, sourceRef: "gmail:t1" };
  expect((await checkIn("2026-11-10T07:05", papers)).alerts).toEqual([papers.title]);
}, 90_000);

test("what the person changed in a chat isn't told back to them", async () => {
  await checkIn("2026-11-09T07:05", { title: "Call Mom", status: "She waits for it", urgent: true });
  t.app.services.tracking.update(only(), { status: "She waits, €70", dueDate: "2026-11-12" });
  expect(await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).toEqual({ said: [], alerts: [] });
}, 90_000);

test("no newer mail, the model adds an amount or puts the date off every morning: nothing after the day itself", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-10" });
  expect((await checkIn("2026-11-10T07:05", { id: only(), status: "€120, and €30 for the keys" })).said).toHaveLength(1);
  expect((await checkIn("2026-11-11T07:05", { id: only(), status: "€120, €45", dueDate: "2026-11-12" })).said).toEqual([]);
  expect((await checkIn("2026-11-12T07:05", { id: only(), dueDate: "2026-11-13" })).said).toEqual([]);
  expect((await checkIn("2026-11-13T07:05", { id: only(), dueDate: "2026-11-14" })).said).toEqual([]);
}, 90_000);

test("marked and unmarked in the same check-in: no alert, and the next time it's said", async () => {
  expect((await checkIn("2026-11-09T07:05", LEASE, { ...LEASE, urgent: false })).alerts).toEqual([]);
  expect((await checkIn("2026-11-10T07:05", { id: only(), urgent: true })).alerts).toEqual([LEASE.title!]);
}, 90_000);

test("told before and due today, by a date from before this check-in: said that day, once", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-11" });
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false });
  expect((await checkIn("2026-11-11T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
  mail("m1");
  expect((await checkIn("2026-11-11T09:05", { id: only(), urgent: false }, { id: only(), urgent: true })).said).toEqual([]);
  // Changed the same day: that's said.
  mail("m2");
  expect((await checkIn("2026-11-11T11:05", { id: only(), status: "Now €150 a month" })).said).toHaveLength(1);
}, 90_000);

test("marked urgent in a chat, not by the check-in: always alerted", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  t.app.services.tracking.update(only(), { urgent: false });
  const rang = alerts.length;
  t.app.services.tracking.update(only(), { urgent: true });
  expect(alerts.length).toBe(rang + 1);
});
