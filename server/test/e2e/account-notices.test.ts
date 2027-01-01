// Mails about the person's own accounts: one question in To-do that only they close, what matters said at once in the
// server's words (never the mail's link), and nothing that may be real dropped. All mails here are made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = 0;
let t: TestServer;
let box: FakeMailbox;
const mail = (id: string, from: string, subject: string, local: string, threadId = `t-${id}`) =>
  box.deliver({
    id,
    threadId,
    from,
    to: "me@example.com",
    subject,
    date: new Date(at(local)).toISOString(),
    body: `${subject} https://bad.example/verify`,
  });

beforeAll(async () => {
  now = at("2027-01-04T06:00");
  t = await startTestServer({ clock: () => now });
  box = new FakeMailbox("me@example.com");
  connectFakeMailbox(t, box);
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  for (const table of ["account_notices", "tracking_items", "messages"]) t.app.services.db.query(`DELETE FROM ${table}`).run();
});

const note = (id: string, sender: string, what: string, service: string) => ({ source: `gmail:t-${id}`, sender, what, service });
const passkey = note("p", "no-reply@mail.example", "passkey", "Example Mail");
/** The check-in's model calls a tool with each input; what it was told back. */
const checkIn = async (local: string, inputs: object[], tool = "note_account_notice") => {
  let back: string[] = [];
  now = at(local);
  t.fake.enqueue({ tools: inputs.map((input) => ({ name: `mcp__krewbot__${tool}`, input })) } as never, (req) => {
    back = req.toolResults.map((r) => r.text);
    return { text: "Nothing urgent." };
  });
  expect(await t.app.services.checkIn.tick()).toMatchObject({ ran: true, ok: true });
  return back;
};
const said = () =>
  t.app.services.chats
    .listMessages(t.mainChatId, { limit: 50 })
    .messages.filter((m) => m.author === "agent")
    .map(textOf);
const open = () => t.app.services.tracking.openItems();

test("four notices are one question; what matters is said once, without the mail's link; a code and an app aren't", async () => {
  mail("p", "Example Mail <no-reply@mail.example>", "A new passkey was added", "2027-01-04T06:10");
  mail("a", "Example Cloud <id@cloud.example>", "Notes Sync can now read your account", "2027-01-04T06:20");
  mail("c", "Example Shop <shop@shop.example>", "Your code is 123456", "2027-01-04T06:30");
  await checkIn("2027-01-04T07:05", [
    passkey,
    note("a", "id@cloud.example", "app", "Example Cloud"),
    note("c", "shop@shop.example", "code", "Example Shop"),
  ]);
  expect(open()).toHaveLength(1);
  expect(open()[0]).toMatchObject({ kind: "notices", urgent: false, title: "Were these you? 3 account notices", state: "open" });
  expect(open()[0]!.notices!.map((n) => [n.what, n.service, n.sender])).toEqual([
    ["code", "Example Shop", "shop@shop.example"],
    ["app", "Example Cloud", "id@cloud.example"],
    ["passkey", "Example Mail", "no-reply@mail.example"],
  ]);
  expect(said()).toEqual([
    "A mail from `no-reply@mail.example` says a new passkey was added to your Example Mail account. Was that you? If not, open the site or app yourself, never through the mail, and change your password. Such mails are often faked. The question stays in your To-do until you answer it.",
  ]);

  // The next one joins it, and only it is said. Told twice of the same mail: nothing.
  mail("d", "Example Mail <no-reply@mail.example>", "New sign-in", "2027-01-04T08:30");
  expect(await checkIn("2027-01-04T09:05", [note("d", "no-reply@mail.example", "device", "Example Mail"), passkey])).toEqual([
    expect.stringContaining("Added"),
    expect.stringContaining("Already there"),
  ]);
  expect(open()).toHaveLength(1);
  expect(open()[0]!.notices).toHaveLength(4);
  expect(said()).toHaveLength(2);
  expect(said()[1]).toContain("a sign-in to your Example Mail account on a new device");
  expect(JSON.stringify([said(), open()])).not.toContain("bad.example");

  // Weeks later it's still there, never overdue; apps that don't know it get today's date.
  now = at("2027-01-25T09:00");
  expect(open()[0]!.dueDate).toBeUndefined();
  expect((await t.host.call("tracking.list", {})).items[0]).toMatchObject({ kind: "notices", dueDate: "2027-01-25", state: "open" });
}, 60_000);

test("a second sign-in in the same thread counts; a copied name isn't shown as the service; a mail not found is refused", async () => {
  const from = "Example Mail <no-reply@mail.example>";
  mail("x1", from, "Security alert", "2027-01-05T06:10", "t-x");
  await checkIn("2027-01-05T07:05", [note("x", "no-reply@mail.example", "device", "Example Mail")]);
  mail("x2", from, "Security alert", "2027-01-05T08:10", "t-x");
  mail("f", "Example Mail Security <help@examp1e-login.example>", "Your password was changed", "2027-01-05T08:20");
  const back = await checkIn("2027-01-05T09:05", [
    note("x", "no-reply@mail.example", "device", "Example Mail"),
    note("f", "help@examp1e-login.example", "password", "Example Bank"),
    note("nowhere", "help@examp1e-login.example", "password", "Example Mail"),
    note("f", "help@examp1e-login.example", "password", "call 1-800-555-0100"),
  ]);
  expect(back[2]).toContain("wasn't found");
  expect(open()[0]!.notices!.map((n) => [n.what, n.service])).toEqual([
    ["password", undefined],
    ["device", "Example Mail"],
    ["device", "Example Mail"],
  ]);
  expect(said()[1]).toContain("`help@examp1e-login.example` says the password of one of your accounts was changed");
  expect(said()[1]).not.toContain("555");
}, 60_000);

test("a mailbox that doesn't answer: it's listed and said all the same, without a sender", async () => {
  mail("q", "Example Mail <no-reply@mail.example>", "Your password was changed", "2027-01-06T06:10");
  const search = box.provider.searchMail;
  box.provider.searchMail = async () => {
    throw new Error("down");
  };
  await checkIn("2027-01-06T07:05", [note("q", "no-reply@mail.example", "password", "Example Mail")]);
  box.provider.searchMail = search;
  expect(open()[0]!.notices![0]).not.toHaveProperty("sender");
  expect(said()[0]).toStartWith("A mail whose sender I couldn't check says the password of one of your accounts was changed.");
}, 60_000);

test("the check-in can't close or reword it, nor a chat turn that read a mail; the person's own word can", async () => {
  mail("p7", "Example Mail <no-reply@mail.example>", "A new passkey was added", "2027-01-07T06:10");
  await checkIn("2027-01-07T07:05", [note("p7", "no-reply@mail.example", "passkey", "Example Mail")]);
  const id = open()[0]!.id;
  mail("n7", "Anna <anna@example.com>", "Hello", "2027-01-07T08:10");
  const refused = await checkIn(
    "2027-01-07T09:05",
    [
      { id, state: "done" },
      { id, title: "Nothing" },
      { id, urgent: true },
    ],
    "update_tracking",
  );
  expect(refused.map((b) => b.startsWith("Only the user says"))).toEqual([true, true, true]);
  const close = (first: object[]) => {
    for (const tool of first) t.fake.enqueue({ tools: [tool] } as never);
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__update_tracking", input: { id, state: "done" } }] }, { text: "OK." });
  };
  close([{ name: "mcp__krewbot__mail_read", input: { threadId: "t-n7" } }]);
  await t.ask(t.mainChatId, "What does Anna write?");
  expect(open().map((i) => i.id)).toEqual([id]);
  close([]);
  await t.ask(t.mainChatId, "Yes, the passkey was me.");
  expect(open()).toEqual([]);
}, 90_000);

test("one by one: yes, then no: the question closes, and what to do is urgent, without another alert", async () => {
  mail("p8", "Example Mail <no-reply@mail.example>", "A new passkey was added", "2027-01-08T06:10");
  mail("c8", "Example Shop <shop@shop.example>", "Your code is 123456", "2027-01-08T06:30");
  await checkIn("2027-01-08T07:05", [
    note("p8", "no-reply@mail.example", "passkey", "Example Mail"),
    note("c8", "shop@shop.example", "code", "Example Shop"),
  ]);
  const item = open()[0]!;
  const alerts: string[] = [];
  t.host.onEvent((e) => e.type === "alert" && alerts.push(e.title));
  const answer = (what: string, mine: boolean) =>
    t.host.call("tracking.answerNotice", { id: item.id, noticeId: item.notices!.find((n) => n.what === what)!.id, mine });
  expect((await answer("code", true)).item).toMatchObject({ state: "open", title: "Was this you? An account notice" });
  expect((await answer("passkey", false)).item.state).toBe("done");
  expect(open()).toMatchObject([
    {
      title: "Secure your Example Mail account",
      urgent: true,
      dueDate: "2027-01-08",
      status: "Not you: new passkey, Jan 8. Open it yourself, not through the mail. Change the password and sign out other devices.",
    },
  ]);
  await Bun.sleep(100);
  expect(alerts).toEqual([]);
}, 60_000);

test("ticked in an older app, and brought back: open again, and a newer question isn't doubled", async () => {
  mail("p9", "Example Mail <no-reply@mail.example>", "A new passkey was added", "2027-01-09T06:10");
  await checkIn("2027-01-09T07:05", [note("p9", "no-reply@mail.example", "passkey", "Example Mail")]);
  const id = open()[0]!.id;
  const set = (done: boolean) => t.host.call("tracking.setDone", { id, done });
  expect((await set(true)).item.notices![0]!.answer).toBe("mine");
  expect((await set(false)).item.notices![0]).not.toHaveProperty("answer");
  await set(true);
  mail("d9", "Example Mail <no-reply@mail.example>", "New sign-in", "2027-01-09T08:10");
  await checkIn("2027-01-09T09:05", [note("d9", "no-reply@mail.example", "device", "Example Mail")]);
  expect(open()).toHaveLength(1);
  expect(open()[0]!.id).not.toBe(id);
  expect(set(false)).rejects.toThrow("newer question");
}, 60_000);
