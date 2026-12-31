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
beforeEach(async () => {
  now = localToInstant("2026-11-09T06:30", tz);
  alerts = [];
  t = await startTestServer({ clock: () => now });
  box = new FakeMailbox("me@example.com");
  connectFakeMailbox(t, box);
  t.app.services.events.subscribe((e) => void (e.type === "alert" && alerts.push((e as { title: string }).title)));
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
  expect(first).toEqual({ said: ["Sign the garage lease for Robin — The landlord waits for it: €120 a month"], alerts: [LEASE.title!] });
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
  expect(said).toEqual(["Reply to Mark — He asks about Friday"]);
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

test("a watch told of it before the check-in did: not said; what an answer said doesn't count", async () => {
  const { chats } = t.app.services;
  chats.addMessage(t.mainChatId, "agent", [{ type: "text", text: "The landlord wrote: the garage lease for Robin is ready to sign." }]);
  expect(await checkIn("2026-11-09T07:05", { ...LEASE, status: "The landlord waits for it" })).toEqual({ said: [], alerts: [] });
  chats.addMessage(t.mainChatId, "user", [{ type: "text", text: "Anything from the school?" }]);
  chats.addMessage(t.mainChatId, "agent", [{ type: "text", text: "The school sent the summer trip consent form." }]);
  const trip = { title: "Return the summer trip consent form", status: "The school needs it", urgent: true, sourceRef: "gmail:t3" };
  expect((await checkIn("2026-11-10T07:05", trip)).said).toHaveLength(1);
}, 90_000);

test("told before and due today, by a date from before this check-in: said that day, once", async () => {
  await checkIn("2026-11-09T07:05", { ...LEASE, dueDate: "2026-11-11" });
  await checkIn("2026-11-10T07:05", { id: only(), urgent: false });
  expect((await checkIn("2026-11-11T07:05", { id: only(), urgent: true })).said).toHaveLength(1);
  await expect(t.app.services.checkIn.tick()).resolves.toMatchObject({ ran: false });
}, 90_000);

test("marked urgent in a chat, not by the check-in: always alerted", async () => {
  await checkIn("2026-11-09T07:05", LEASE);
  t.app.services.tracking.update(only(), { urgent: false });
  const rang = alerts.length;
  t.app.services.tracking.update(only(), { urgent: true });
  expect(alerts.length).toBe(rang + 1);
});
