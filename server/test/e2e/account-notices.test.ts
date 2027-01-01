// Mails about the person's own accounts: one question in To-do that only they close, what matters said at once in the
// server's words (never the mail's link), and nothing that may be real dropped. All mails here are made up.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { AccountNotices } from "../../src/checkin/notices.ts";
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
const passkey = note("p", "no-reply@examplemail.example", "passkey", "Example Mail");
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
  mail("p", "Example Mail <no-reply@examplemail.example>", "A new passkey was added", "2027-01-04T06:10");
  mail("a", "Example Cloud <id@examplecloud.example>", "Notes Sync can now read your account", "2027-01-04T06:20");
  mail("c", "Example Shop <shop@exampleshop.example>", "Your code is 123456", "2027-01-04T06:30");
  await checkIn("2027-01-04T07:05", [
    passkey,
    note("a", "id@examplecloud.example", "app", "Example Cloud"),
    note("c", "shop@exampleshop.example", "code", "Example Shop"),
  ]);
  expect(open()).toHaveLength(1);
  expect(open()[0]).toMatchObject({ kind: "notices", urgent: false, title: "Were these you? 3 account notices", state: "open" });
  expect(open()[0]!.notices!.map((n) => [n.what, n.service, n.sender])).toEqual([
    ["code", "Example Shop", "shop@exampleshop.example"],
    ["app", "Example Cloud", "id@examplecloud.example"],
    ["passkey", "Example Mail", "no-reply@examplemail.example"],
  ]);
  expect(said()).toEqual([
    "A mail from `no-reply@examplemail.example` says a new passkey was added to your Example Mail account. Was that you? If not, open the site or app yourself, never through the mail, and change your password. Such mails are often faked. The question stays in your To-do until you answer it.",
  ]);

  // The next one joins it, and only it is said. Told twice of the same mail: nothing.
  mail("d", "Example Mail <no-reply@examplemail.example>", "New sign-in", "2027-01-04T08:30");
  expect(await checkIn("2027-01-04T09:05", [note("d", "no-reply@examplemail.example", "device", "Example Mail"), passkey])).toEqual([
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
  expect((await t.host.call("tracking.list", {})).groups).toBe(true);
  expect((await t.host.call("tracking.list", {})).items[0]).toMatchObject({ kind: "notices", dueDate: "2027-01-25", state: "open" });
}, 60_000);

test("a second sign-in in the same thread counts; a copied name isn't shown as the service; a mail not found is refused", async () => {
  const from = "Example Mail <no-reply@examplemail.example>";
  mail("x1", from, "Security alert", "2027-01-05T06:10", "t-x");
  await checkIn("2027-01-05T07:05", [note("x", "no-reply@examplemail.example", "device", "Example Mail")]);
  mail("x2", from, "Security alert", "2027-01-05T08:10", "t-x");
  mail("f", "Example Mail Security <help@examp1e-login.example>", "Your password was changed", "2027-01-05T08:20");
  const back = await checkIn("2027-01-05T09:05", [
    note("x", "no-reply@examplemail.example", "device", "Example Mail"),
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
  mail("q", "Example Mail <no-reply@examplemail.example>", "Your password was changed", "2027-01-06T06:10");
  const search = box.provider.searchMail;
  box.provider.searchMail = async () => {
    throw new Error("down");
  };
  await checkIn("2027-01-06T07:05", [note("q", "no-reply@examplemail.example", "password", "Example Mail")]);
  box.provider.searchMail = search;
  expect(open()[0]!.notices![0]).not.toHaveProperty("sender");
  expect(said()[0]).toStartWith("A mail from a sender I can't confirm says the password of one of your accounts was changed.");
}, 60_000);

test("the check-in can't close or reword it, nor a chat turn that read a mail; the person's own word can", async () => {
  mail("p7", "Example Mail <no-reply@examplemail.example>", "A new passkey was added", "2027-01-07T06:10");
  await checkIn("2027-01-07T07:05", [note("p7", "no-reply@examplemail.example", "passkey", "Example Mail")]);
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
  // Also while the person's own turn runs in the same chat.
  const turns = t.app.services.turns as unknown as { ownerTurns: Map<string, string> };
  turns.ownerTurns.set(t.mainChatId, "");
  mail("m7", "Anna <anna@example.com>", "Hello again", "2027-01-07T10:10");
  const during = await checkIn("2027-01-07T11:05", [{ id, state: "done" }], "update_tracking");
  turns.ownerTurns.delete(t.mainChatId);
  expect(during[0]).toStartWith("Only the user says");
  const close = (first: object[]) => {
    for (const tool of first) t.fake.enqueue({ tools: [tool] } as never);
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__update_tracking", input: { id, state: "done" } }] }, { text: "OK." });
  };
  close([{ name: "mcp__krewbot__mail_read", input: { threadId: "t-n7" } }]);
  await t.ask(t.mainChatId, "What does Anna write?");
  expect(open().map((i) => i.id)).toEqual([id]);
  // Nor in a later turn: what it read is still before it. To-do is where they answer then.
  let back = "";
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__update_tracking", input: { id, state: "done" } }] }, (req) => {
    back = req.toolResults[0]!.text;
    return { text: "Please answer it in To-do." };
  });
  await t.ask(t.mainChatId, "Yes, that was me.");
  expect(back).toContain("ask them to answer it in To-do");
  expect(open().map((i) => i.id)).toEqual([id]);
  // Asked again since (a new one came): their word counts.
  mail("q7", "Example Mail <no-reply@examplemail.example>", "A new passkey was added", "2027-01-07T12:10");
  await checkIn("2027-01-07T13:05", [note("q7", "no-reply@examplemail.example", "passkey", "Example Mail")]);
  close([]);
  await t.ask(t.mainChatId, "Yes, both passkeys were me.");
  expect(open()).toEqual([]);
}, 90_000);

test("one by one: yes, then no: the question closes, and what to do is urgent, without another alert", async () => {
  mail("p8", "Example Mail <no-reply@examplemail.example>", "A new passkey was added", "2027-01-08T06:10");
  mail("c8", "Example Shop <shop@exampleshop.example>", "Your code is 123456", "2027-01-08T06:30");
  await checkIn("2027-01-08T07:05", [
    note("p8", "no-reply@examplemail.example", "passkey", "Example Mail"),
    note("c8", "shop@exampleshop.example", "code", "Example Shop"),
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
  mail("p9", "Example Mail <no-reply@examplemail.example>", "A new passkey was added", "2027-01-09T06:10");
  await checkIn("2027-01-09T07:05", [note("p9", "no-reply@examplemail.example", "passkey", "Example Mail")]);
  const id = open()[0]!.id;
  const set = (done: boolean) => t.host.call("tracking.setDone", { id, done });
  expect((await set(true)).item.notices![0]!.answer).toBe("mine");
  expect((await set(false)).item.notices![0]).not.toHaveProperty("answer");
  await set(true);
  mail("d9", "Example Mail <no-reply@examplemail.example>", "New sign-in", "2027-01-09T08:10");
  await checkIn("2027-01-09T09:05", [note("d9", "no-reply@examplemail.example", "device", "Example Mail")]);
  expect(open()).toHaveLength(1);
  expect(open()[0]!.id).not.toBe(id);
  expect(set(false)).rejects.toThrow("newer question");
}, 60_000);

const blind = async (run: () => Promise<unknown>) => {
  const search = box.provider.searchMail;
  box.provider.searchMail = async () => {
    throw new Error("down");
  };
  await run();
  box.provider.searchMail = search;
};
const from = "Example Mail <no-reply@examplemail.example>";
const device = (thread: string) => note(thread, "no-reply@examplemail.example", "device", "Example Mail");

test("nothing is lost: two in one thread at once, one after an answer with the mailbox down; and nothing is asked twice", async () => {
  mail("y1", from, "Security alert", "2027-01-10T06:10", "t-y");
  mail("y2", from, "Security alert", "2027-01-10T06:20", "t-y");
  await checkIn("2027-01-10T07:05", [device("y"), device("y")]);
  expect(open()[0]!.notices).toHaveLength(2);
  await t.host.call("tracking.setDone", { id: open()[0]!.id, done: true });
  mail("y3", from, "Security alert", "2027-01-10T08:10", "t-y");
  await blind(() => checkIn("2027-01-10T09:05", [device("y")]));
  expect(open()[0]!.notices).toHaveLength(1);
  const before = said().length;
  // Its mailbox answers again: the same mail, now with its sender.
  mail("other", "Anna <anna@example.com>", "Hello", "2027-01-10T10:10");
  await checkIn("2027-01-10T11:05", [device("y")]);
  expect(open()[0]!.notices!.map((n) => n.sender)).toEqual(["no-reply@examplemail.example"]);
  expect(said()).toHaveLength(before);
}, 60_000);

test("mail the server may not search is listed, not refused", async () => {
  mail("z", from, "Your password was changed", "2027-01-11T06:10");
  const permission = t.app.services.connections.permission.bind(t.app.services.connections);
  t.app.services.connections.permission = ((c: string, g: string) =>
    g === "read_email" ? "ask" : permission(c as never, g as never)) as never;
  await checkIn("2027-01-11T07:05", [note("z", "no-reply@examplemail.example", "password", "Example Mail")]);
  t.app.services.connections.permission = permission as never;
  expect(open()[0]!.notices![0]).toMatchObject({ what: "password" });
  expect(open()[0]!.notices![0]).not.toHaveProperty("sender");
}, 60_000);

test("a tick answers what was told, not what came in meanwhile", () => {
  const { tracking } = t.app.services;
  now = at("2027-01-12T09:00");
  const put = (mailId: string, what: "code" | "password") =>
    tracking.addNotice(t.mainChatId, { source: `gmail:${mailId}`, mailId, what, serious: what !== "code" });
  put("c", "code");
  put("w", "password");
  const { id } = open()[0]!;
  expect(tracking.setDone(id, true)).toMatchObject({ state: "open", title: "Was this you? An account notice" });
  expect(tracking.untoldNotices()!.notices.map((n) => n.what)).toEqual(["password"]);
  // Now it's all they see.
  expect(tracking.setDone(id, true).state).toBe("done");
});

test("dismissed (older apps offer it): closed without an answer, not as theirs; a later one is asked", async () => {
  mail("k", from, "New sign-in", "2027-01-12T10:10", "t-k");
  await checkIn("2027-01-12T11:05", [device("k")]);
  const { item } = await t.host.call("tracking.dismiss", { id: open()[0]!.id });
  expect(item.state).toBe("dismissed");
  expect(item.notices![0]).not.toHaveProperty("answer");
  mail("k2", from, "New sign-in", "2027-01-12T12:10", "t-k");
  await blind(() => checkIn("2027-01-12T13:05", [device("k")]));
  expect(open()).toHaveLength(1);
});

test("a name its address doesn't have isn't shown, and \"not me\" never names a strange address", async () => {
  mail("e", "Example Bank <x@evil-login.example>", "Your password was changed", "2027-01-13T06:10");
  await checkIn("2027-01-13T07:05", [note("e", "x@evil-login.example", "password", "Example Bank")]);
  const item = open()[0]!;
  expect(JSON.stringify([said(), item])).not.toContain("Example Bank");
  expect(item.status).toContain("Password changed (x@evil-login.example)");
  await t.host.call("tracking.answerNotice", { id: item.id, noticeId: item.notices![0]!.id, mine: false });
  expect(open()[0]!.title).toBe("Secure the account");
  expect(JSON.stringify(open()[0])).not.toContain("evil");
  // Brought back: asked again, in whole words.
  expect((await t.host.call("tracking.setDone", { id: item.id, done: false })).item).toMatchObject({
    title: "Was this you? An account notice",
    status: expect.stringContaining("Jan 13"),
  });
}, 60_000);

test("in the chat, one by one: the device wasn't them, the rest were", async () => {
  mail("p14", from, "A new passkey was added", "2027-01-14T06:10");
  mail("d14", "Example Cloud <id@examplecloud.example>", "New sign-in", "2027-01-14T06:20");
  await checkIn("2027-01-14T07:05", [
    note("p14", "no-reply@examplemail.example", "passkey", "Example Mail"),
    note("d14", "id@examplecloud.example", "device", "Example Cloud"),
  ]);
  const { id, notices } = open()[0]!;
  const one = (what: string) => notices!.find((n) => n.what === what)!.id;
  let listed = "";
  const back: string[] = [];
  const update = (input: object) => ({ tools: [{ name: "mcp__krewbot__update_tracking", input: { id, ...input } }] });
  t.fake.enqueue(
    { tools: [{ name: "mcp__krewbot__list_tracking", input: {} }] },
    (req) => {
      listed = req.toolResults[0]!.text;
      return update({ werentThem: ["nonsense"], state: "done" });
    },
    (req) => {
      back.push(req.toolResults[0]!.text);
      return update({ werentThem: [one("device")], state: "done" });
    },
    (req) => {
      back.push(req.toolResults[0]!.text);
      return { text: "Noted." };
    },
  );
  await t.ask(t.mainChatId, "The sign-in on the new device wasn't me, the other one was.");
  expect(listed).toContain(`Sign-in on a new device, Example Cloud, from id@examplecloud.example, 2027-01-14 [${one("device")}]`);
  expect(back[0]).toContain("Nothing was changed");
  expect(back[1]).toBe(
    'Noted. Added to To-do as urgent: "Secure your Example Cloud account"; don\'t add it again. That question is closed.',
  );
  expect(open().map((i) => [i.title, i.urgent])).toEqual([["Secure your Example Cloud account", true]]);
}, 60_000);

test('in the chat, "all of those" is what they were told of; a code is asked about first', async () => {
  mail("p17", from, "A new passkey was added", "2027-01-14T10:10");
  mail("c17", "Example Shop <shop@exampleshop.example>", "Your code is 123456", "2027-01-14T10:20");
  await checkIn("2027-01-14T11:05", [
    note("p17", "no-reply@examplemail.example", "passkey", "Example Mail"),
    note("c17", "shop@exampleshop.example", "code", "Example Shop"),
  ]);
  const item = open().find((i) => i.kind === "notices")!;
  const answer = async (text: string, input: object) => {
    let back = "";
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__list_tracking", input: {} }] },
      { tools: [{ name: "mcp__krewbot__update_tracking", input: { id: item.id, ...input } }] },
      (req) => {
        back = req.toolResults[0]!.text;
        return { text: "OK." };
      },
    );
    await t.ask(t.mainChatId, text);
    return back;
  };
  const code = item.notices!.find((n) => n.what === "code")!.id;
  const first = await answer("Yes, all of those were me.", { state: "done" });
  expect(first).toContain(`they're not answered: Sign-in code, Example Shop [${code}]`);
  expect(
    open()
      .find((i) => i.id === item.id)!
      .notices!.map((n) => [n.what, n.answer]),
  ).toEqual(
    expect.arrayContaining([
      ["passkey", "mine"],
      ["code", undefined],
    ]),
  );
  expect(await answer("That was me too.", { wereThem: [code] })).toBe("Noted. That question is closed.");
  expect(open().some((i) => i.id === item.id)).toBe(false);
}, 60_000);

test("its thread isn't a To-do of its own or a Feed post too", async () => {
  mail("h", from, "A new passkey was added", "2027-01-15T06:10");
  await checkIn("2027-01-15T07:05", [note("h", "no-reply@examplemail.example", "passkey", "Example Mail")]);
  mail("h2", "Anna <anna@example.com>", "Hello", "2027-01-15T08:10");
  const back = await checkIn("2027-01-15T09:05", [{ title: "New passkey", body: "Added today.", sourceRef: "gmail:t-h" }], "feed_post");
  expect(back[0]).toContain("account notices");
  mail("h3", "Anna <anna@example.com>", "Hello", "2027-01-15T10:10");
  await checkIn("2027-01-15T11:05", [{ title: "Check the passkey", status: "Now", urgent: true, sourceRef: "gmail:t-h" }], "track");
  expect(open()).toHaveLength(1);
}, 60_000);

test("a mail without a readable date is listed too; with no mailbox to ask, so is any", async () => {
  const { tracking } = t.app.services;
  now = at("2027-01-16T09:00");
  const undated = { id: "nd", threadId: "t-nd", from, subject: "New passkey", date: "" };
  const box = { ref: () => ["gmail:t-nd"], search: async () => ({ mails: [undated], partial: false }), read: async () => "" };
  const notices = (boxes: object[]) =>
    new AccountNotices({
      mailboxes: () => ({ boxes: boxes as never, skipped: false }),
      tracking,
      chatId: () => t.mainChatId,
      now: () => now,
    });
  await notices([box]).note(note("nd", "no-reply@examplemail.example", "passkey", "Example Mail"));
  expect(await notices([]).note(note("no", "no-reply@examplemail.example", "password", "Example Mail"))).toHaveProperty("text");
  expect(open()[0]!.notices!.map((n) => [n.what, n.at])).toEqual(
    expect.arrayContaining([
      ["passkey", now],
      ["password", now],
    ]),
  );
});

test("a changed password the check-in passed by is listed and said all the same, once; a newsletter isn't", async () => {
  mail("m18", "Poczta Przyklad <pomoc@pocztaprzyklad.example>", "Hasło do Twojego konta zostało zmienione", "2027-01-18T06:10");
  mail("w18", "Example Cloud <hello@examplecloud.example>", "Your January security newsletter", "2027-01-18T06:15");
  mail("s18", "Example Mail <news@examplemail.example>", "5 tips for a safer account", "2027-01-18T06:20");
  mail("h18", "Example Mail <news@examplemail.example>", "How to change your password in two steps", "2027-01-18T06:25");
  // One it put in To-do is handled; one from before this check-in's time isn't looked for.
  mail("t18", "Example Shop <shop@exampleshop.example>", "Your password was changed", "2027-01-18T06:30");
  mail("o18", "Example Cloud <id@examplecloud.example>", "Your password was changed", "2027-01-10T06:30");
  await checkIn("2027-01-18T07:05", [{ title: "Example Shop password", status: "Look at it", sourceRef: "gmail:t-t18" }], "track");
  const item = () => open().find((i) => i.kind === "notices");
  expect(item()!.notices!.map((n) => [n.what, n.service, n.sender])).toEqual([
    ["password", "Poczta Przyklad", "pomoc@pocztaprzyklad.example"],
  ]);
  expect(said()).toEqual([
    expect.stringContaining("`pomoc@pocztaprzyklad.example` says the password of your Poczta Przyklad account was changed. Was that you?"),
  ]);
  // Answered: not again. A mailbox that didn't answer is asked again next time.
  await t.host.call("tracking.setDone", { id: item()!.id, done: true });
  mail("r18", "Example Mail <no-reply@examplemail.example>", "Your recovery email was changed", "2027-01-18T08:10");
  const search = box.provider.searchMail;
  box.provider.searchMail = async () => {
    throw new Error("down");
  };
  await checkIn("2027-01-18T09:05", []);
  expect(item()).toBeUndefined();
  box.provider.searchMail = search;
  mail("n18", "Anna <anna@example.com>", "Hello", "2027-01-18T10:10");
  await checkIn("2027-01-18T11:05", []);
  expect(item()!.notices!.map((n) => n.what)).toEqual(["recovery"]);
  expect(said()).toHaveLength(2);
}, 90_000);

test("a service is named only where the site is its own, not anyone's or one that looks like it", async () => {
  const { tracking } = t.app.services;
  now = at("2027-01-19T09:00");
  const named = async (address: string, name: string) => {
    tracking["db"].query("DELETE FROM account_notices").run();
    const found = { id: "x", threadId: "t-x", from: `X <${address}>`, subject: "s", date: new Date(now).toISOString() };
    const box = { ref: () => ["gmail:t-x"], search: async () => ({ mails: [found], partial: false }), read: async () => "" };
    const n = new AccountNotices({
      mailboxes: () => ({ boxes: [box] as never, skipped: false }),
      tracking,
      chatId: () => t.mainChatId,
      now: () => now,
    });
    await n.note(note("x", address, "password", name));
    return n.message()!.text.includes(`your ${name} account`);
  };
  for (const [address, name] of [
    ["a@accounts.examplemail.com", "Example Mail"],
    ["a@examplemail.co.uk", "Example Mail"],
    ["a@examplemail.de", "Example Mail"],
  ] as const)
    expect([address, await named(address, name)]).toEqual([address, true]);
  for (const [address, name] of [
    ["a@examplemail.abc.io", "Example Mail"],
    ["a@example-mail.com", "Examplemail"],
    ["a@examplemail.xyz", "Example Mail"],
    ["a@examplemail.other.com", "Example Mail"],
    ["someone@gmail.com", "Gmail"],
  ] as const)
    expect([address, await named(address, name)]).toEqual([address, false]);
});

test("an older mail in the same thread isn't news; after the answer it's no Feed post, and \"not me\" isn't said again", async () => {
  mail("o20", "Example Mail <no-reply@examplemail.example>", "Security alert", "2026-12-28T06:10", "t-s20");
  mail("p20", "Example Mail <no-reply@examplemail.example>", "Security alert", "2027-01-20T06:10", "t-s20");
  const one = note("s20", "no-reply@examplemail.example", "device", "Example Mail");
  expect((await checkIn("2027-01-20T07:05", [one, one])).filter((b) => b.startsWith("Already there"))).toHaveLength(1);
  const item = open()[0]!;
  expect(item.notices).toHaveLength(1);
  await t.host.call("tracking.answerNotice", { id: item.id, noticeId: item.notices![0]!.id, mine: false });
  const before = said().length;
  mail("n20", "Anna <anna@example.com>", "Hello", "2027-01-20T08:10");
  const back = await checkIn("2027-01-20T09:05", [{ title: "New sign-in", body: "Today.", sourceRef: "gmail:t-s20" }], "feed_post");
  expect(back[0]).toContain("account notices");
  expect(said()).toHaveLength(before);
}, 60_000);
