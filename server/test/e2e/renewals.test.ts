// Renewals and price increases found in mail: only with an earlier receipt from the same address, never what a made-up
// mail wants said (a link, a phone number), in To-do for everyone, and said once from 9:00 only where the assistant may
// write on its own. All mails here are made up.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Mailbox, plainText, priceOf, Renewals, saysDay, saysPrice, saysRise, senderOf } from "../../src/checkin/renewals.ts";
import { RefusedMail, refKey } from "../../src/checkin/refused-mail.ts";
import { mailText } from "../../src/connectors/mail-apps.ts";
import { openDatabase } from "../../src/db/database.ts";
import { Unasked } from "../../src/proactive/unasked.ts";
import type { FeedPost, TrackingItem } from "../../src/protocol/models.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2027-01-04T06:00");
let t: TestServer;
const box = new FakeMailbox("me@example.com");
const mail = (id: string, from: string, subject: string, date: string, body = subject) => ({
  id,
  threadId: `t-${id}`,
  from,
  to: "me@example.com",
  subject,
  date: new Date(at(`${date}T10:00`)).toISOString(),
  body,
});

beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  connectFakeMailbox(t, box);
  box.add(
    mail("r1", "Example Cloud <billing@cloud.example>", "Your receipt from Example Cloud", "2026-01-14"),
    mail(
      "n1",
      "Example Cloud <billing@cloud.example>",
      "Example Cloud renews on 14 January",
      "2027-01-03",
      "Your yearly plan renews on 14 January for $119.00.",
    ),
    mail("r2", "Example TV <billing@tv.example>", "Payment received: Example TV", "2026-11-20"),
    mail(
      "n2",
      "Example TV <billing@tv.example>",
      "Example TV: a change to your price",
      "2027-01-03",
      "From February 1st it goes from $15.00 to $18.00.",
    ),
    // Scams: an address never heard from, one that only borrows the real one as its name, and one whose own "receipt"
    // came the day before.
    mail("s1", "Norton <renewals@norton-help.example>", "Norton renews on 14 January for $499.00, call to cancel", "2027-01-03"),
    mail("s2", '"billing@cloud.example" <desk@bad.example>', "Example Cloud renews for $499.00", "2027-01-03"),
    // One whose From line shows two addresses, the real one last; and one whose "receipt" says it's three weeks old.
    mail(
      "s4",
      "desk <desk@bad.example>, Example Cloud <billing@cloud.example>",
      "Example Cloud renews on 14 January for $499.00",
      "2027-01-03",
    ),
    { ...mail("s5a", "Safe Mail <pay@safemail.example>", "Your receipt from Safe Mail", "2026-12-10"), arrived: "2027-01-03T09:59:00Z" },
    mail("s5b", "Safe Mail <pay@safemail.example>", "Safe Mail renews on 14 January for $399.00", "2027-01-03"),
    mail("s3a", "PC Care <pay@pccare.example>", "Your receipt from PC Care", "2027-01-02"),
    mail("s3b", "PC Care <pay@pccare.example>", "PC Care renews on 14 January for $399.00", "2027-01-03"),
  );
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const cloud = {
  source: "gmail:t-n1",
  sender: "billing@cloud.example",
  kind: "yearly",
  service: "Example Cloud",
  day: "2027-01-14",
  price: "$119.00",
};
const tv = {
  source: "gmail:t-n2",
  sender: "billing@tv.example",
  kind: "price",
  service: "Example TV",
  day: "2027-02-01",
  price: "$18.00",
  oldPrice: "$15.00",
};
const tick = (local: string) => {
  now = at(local);
  return t.app.services.checkIn.tick();
};
const said = () =>
  t.app.services.chats
    .listMessages(t.mainChatId, { limit: 200 })
    .messages.filter((m) => m.author === "agent")
    .map(textOf);
/** The check-in's model calls the tool once per input; what it was told back. */
const noted = async (local: string, inputs: Array<Record<string, unknown>>) => {
  let back: string[] = [];
  t.fake.enqueue({ tools: inputs.map((input) => ({ name: "mcp__krewbot__note_renewal", input })) }, (req) => {
    back = req.toolResults.map((r) => r.text);
    return { text: "Nothing urgent." };
  });
  expect(await tick(local)).toMatchObject({ ran: true, morning: true, ok: true });
  return back;
};
const todos = () => t.app.services.tracking.openItems().map((i) => [i.title, i.status, i.dueDate]);

test("made-up renewal mails never get in, nor anything to act on in a real one's place", async () => {
  const back = await noted("2027-01-04T07:05", [
    { ...cloud, source: "gmail:t-s1", sender: "renewals@norton-help.example", service: "Norton", price: "$499.00" },
    // The real address claimed for a mail that isn't from it.
    { ...cloud, source: "gmail:t-s2", price: "$499.00" },
    { ...cloud, source: "gmail:t-s2", sender: "desk@bad.example", price: "$499.00" },
    { ...cloud, source: "gmail:t-s3b", sender: "pay@pccare.example", service: "PC Care", price: "$399.00" },
    { ...cloud, source: "gmail:t-s4", price: "$499.00" },
    { ...cloud, source: "gmail:t-s5b", sender: "pay@safemail.example", service: "Safe Mail", price: "$399.00" },
    // The real mail, with another price, another day or a name it doesn't have.
    { ...cloud, price: "$499.00" },
    { ...cloud, day: "2027-01-05" },
    { ...cloud, service: "Account hacked reply now" },
    { ...cloud, service: "Example Cloud １８００５５５０１００" },
    { ...cloud, service: "call 1-800-555-0100" },
    { ...cloud, service: "cloud.example/cancel" },
    { ...cloud, price: "$119 cloud.example" },
    { ...cloud, day: "2026-12-30" },
    { ...tv, oldPrice: "$20.00" },
  ]);
  expect(back).toHaveLength(15);
  expect(back[0]).toContain("no earlier receipt");
  expect(back[1]).toContain("wasn't found from that address");
  expect(back[2]).toContain("wasn't found from that address");
  expect(back[3]).toContain("no earlier receipt");
  expect(back[4]).toContain("wasn't found from that address");
  expect(back[5]).toContain("no earlier receipt");
  expect(back[6]).toContain("doesn't say this price");
  expect(back[7]).toContain("doesn't say this day");
  expect(back[8]).toContain("sender's own name");
  for (const b of back) expect(b).not.toContain("Added");
  expect(todos()).toEqual([]);
  await tick("2027-01-04T09:00");
  expect(said()).toEqual([]);
}, 60_000);

test("a real one goes to To-do for everyone, with the sender's address, once; no message where the switch is off", async () => {
  expect((await noted("2027-01-05T07:05", [cloud, cloud]))[1]).toContain("Already noted");
  expect(todos()).toEqual([["Example Cloud renews", "$119.00, says a mail from billing@cloud.example. Not checked.", "2027-01-14"]]);
  t.fake.enqueue({ text: "Nothing urgent." });
  await tick("2027-01-07T07:05");
  await tick("2027-01-07T09:00");
  expect(said()).toEqual([]);
}, 60_000);

test("where it may write on its own: a price increase the same morning, a renewal a week before, each once", async () => {
  await t.app.services.settings.file.update((d) => void (d.alpha = { ...d.alpha, proactive: true }));
  now = at("2027-01-06T06:00");
  // Back a day: the check-in has run that far, so its last day is cleared.
  t.app.services.db.run("DELETE FROM kv WHERE key IN ('checkIn.lastDay', 'checkIn.lastSlot')");
  await noted("2027-01-06T07:05", [tv]);
  expect(said()).toEqual([]);
  await tick("2027-01-06T09:00");
  expect(said()).toEqual([
    "Price change: Example TV goes from $15.00 to $18.00 on 1 February, says a mail from `billing@tv.example`. I haven't checked it.",
  ]);
  // No look brings the same mail up again.
  expect(t.app.services.unasked.used("gmail:t-n2")).toBe(true);

  t.fake.enqueue({ text: "Nothing urgent." });
  await tick("2027-01-07T07:05");
  await tick("2027-01-07T09:00");
  expect(said().slice(1)).toEqual([
    "Coming up, Thursday 14 January: Example Cloud renews for $119.00, says a mail from `billing@cloud.example`. I haven't checked it.",
  ]);
  t.fake.enqueue({ text: "Nothing urgent." });
  await tick("2027-01-08T07:05");
  await tick("2027-01-08T09:00");
  expect(said()).toHaveLength(2);
}, 90_000);

describe("a refused mail stays out of To-do and the Feed in that run", () => {
  const fake = { ...cloud, source: "gmail:t-s1", sender: "renewals@norton-help.example", service: "Norton", price: "$499.00" };
  const warn = { title: "Check the Norton charge", status: "Call 1-800-555-0100" };
  const call = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
  let day = 9;
  /** One morning check-in whose model takes these steps: what its last step was told, and the open To-dos and posts it left. */
  type Calls = Array<{ name: string; input: Record<string, unknown> }>;
  const run = async (...given: Array<Calls | (() => Calls) | string>) => {
    let back: string[] = [];
    // Its closing line, about the item it added last.
    const line = given.find((g) => typeof g === "string");
    const steps = given.filter((g) => typeof g !== "string");
    t.fake.reset();
    t.fake.enqueue(...steps.map((g) => (typeof g === "function" ? () => ({ tools: g() }) : { tools: g })), (req) => {
      back = req.toolResults.map((r) => r.text);
      const id = /\[(T\d+)\]/.exec(back.at(-1) ?? "")?.[1];
      return { text: line ? `${id}: ${line}` : "Nothing urgent." };
    });
    const before = new Set(t.app.services.tracking.openItems().map((i) => i.id));
    expect(await tick(`2027-01-${String(day++).padStart(2, "0")}T07:05`)).toMatchObject({ ran: true, ok: true });
    const added = t.app.services.tracking.openItems().filter((i) => !before.has(i.id));
    const last = steps.at(-1)!;
    return { back: typeof last === "function" ? back : back.slice(-last.length), added: added.map((i) => i.title) };
  };
  const inFeed = () => t.app.services.feed.list().map((p) => p.title);

  test("tried again after it, by any source or none; another mail still gets in", async () => {
    const { back, added } = await run(
      [call("note_renewal", fake)],
      [
        call("track", { ...warn, sourceRef: "gmail:t-s1" }),
        call("track", { title: "Check that charge", status: "Call them", sourceRef: " GMAIL:t-s1 " }),
        call("track", { title: "Check that charge", status: "Call them" }),
        call("track", { title: "Check that charge", status: "Call them", sourceRef: "web:norton" }),
        call("track", { ...warn, sourceRef: "gmail:t-r2" }),
        call("feed_post", { title: "Check that charge", body: "Call them", sourceRef: "gmail:t-s1" }),
        call("track", { title: "Answer Anna", status: "She asked about Friday", sourceRef: "gmail:t-r2" }),
      ],
    );
    for (const i of [0, 1, 5]) expect(back[i], String(i)).toContain("refused this mail");
    expect(back[4]).toContain("no phone number or link");
    expect(back[2]).toContain("Pass its source");
    expect(back[3]).not.toContain("Added");
    expect(added).toEqual(["Answer Anna"]);
    expect(inFeed()).not.toContain("Check that charge");
  }, 60_000);

  test("added before it was refused: taken back, and a real renewal stays", async () => {
    const { added } = await run(
      [
        call("track", { ...warn, sourceRef: "gmail:t-s1", urgent: true }),
        call("track", { title: "Norton: $499.00", status: "Call them" }),
        call("feed_post", { title: "A charge is coming", body: "Call them", sourceRef: "gmail:t-s1" }),
      ],
      [call("note_renewal", fake)],
    );
    expect(added).toEqual([]);
    expect(inFeed()).not.toContain("A charge is coming");
  }, 60_000);

  test("a call with a wrong field counts as refused too", async () => {
    const { added } = await run(
      [call("note_renewal", { ...fake, price: "$499.00 per year, renews by itself", kind: "annual" })],
      [call("track", { ...warn, sourceRef: "gmail:t-s1" })],
    );
    expect(added).toEqual([]);
  }, 60_000);

  test("another To-do isn't rewritten with it, before or after; its own news and closing it still work", async () => {
    const { tracking } = t.app.services;
    const { item } = tracking.track(t.mainChatId, { title: "Call the plumber", status: "Waiting", sourceRef: "gmail:t-n2" });
    await run(
      [call("update_tracking", { id: item.id, ...warn })],
      [call("note_renewal", fake)],
      [call("update_tracking", { id: item.id, ...warn })],
    );
    const now = () => tracking.list().find((i) => i.id === item.id)!;
    expect([now().title, now().status]).toEqual(["Call the plumber", "Waiting"]);
    await run([call("note_renewal", fake)], [call("update_tracking", { id: item.id, status: "He comes on Friday", state: "done" })]);
    expect([now().status, now().state]).toEqual(["He comes on Friday", "done"]);
  }, 60_000);

  test("a quote mark in what the model passes doesn't let it through", async () => {
    for (const odd of [{ service: 'Norton "360" (a+b' }, { sender: '"Norton" <renewals@norton-help.example>' }]) {
      const { back, added } = await run([call("note_renewal", { ...fake, ...odd })], [call("track", { ...warn, sourceRef: "gmail:t-s1" })]);
      expect(back[0]).toContain("refused this mail");
      expect(added).toEqual([]);
    }
  }, 60_000);

  test("what the person adds meanwhile stays, and so does another mail's To-do that shares a word", async () => {
    const { tracking } = t.app.services;
    box.add(
      mail("pay", "Payment <pay@bad.example>", "Your plan renews on 14 February for $77.00", "2027-01-03"),
      mail("rent", "Lena <lena@home.example>", "Rent", "2027-01-03"),
      mail("date", "Lena <lena@home.example>", "Date", "2027-01-03"),
    );
    let mine = "";
    const { added } = await run(
      [call("track", { title: "Rent payment due", status: "Pay by Friday", sourceRef: "gmail:t-rent" })],
      () => {
        mine = tracking.track(t.mainChatId, { title: "Cancel Norton before May", status: "$499.00, asked in chat" }).item.id;
        return [
          call("note_renewal", fake),
          call("note_renewal", { ...fake, source: "gmail:t-pay", sender: "pay@bad.example", service: "Payment", price: "$77.00" }),
        ];
      },
      [call("track", { title: "Confirm the payment date", status: "Room 499, Friday", sourceRef: "gmail:t-date" })],
    );
    expect(added.sort()).toEqual(["Cancel Norton before May", "Confirm the payment date", "Rent payment due"]);
    expect(tracking.list().find((i) => i.id === mine)!.status).toBe("$499.00, asked in chat");
  }, 60_000);

  test("a rewritten item goes back whole: urgency, date and state too; without the name, a number to call isn't let in", async () => {
    const { tracking } = t.app.services;
    const { item } = tracking.track(t.mainChatId, { title: "Water the plants", status: "Weekly", sourceRef: "gmail:own-1" });
    await run(
      [call("update_tracking", { id: item.id, ...warn, urgent: true, dueDate: "2027-02-14", state: "done" })],
      [call("note_renewal", fake)],
    );
    expect(tracking.list().find((i) => i.id === item.id)).toMatchObject({
      title: "Water the plants",
      status: "Weekly",
      urgent: false,
      state: "open",
    });
    expect(tracking.list().find((i) => i.id === item.id)!.dueDate).toBeUndefined();
    const { back } = await run(
      [call("note_renewal", fake)],
      [
        call("update_tracking", { id: item.id, title: "Antivirus charge", status: "Call 1-800-555-0100" }),
        call("update_tracking", { id: item.id, status: "See refund-help.example/now" }),
      ],
    );
    for (const b of back) expect(b).toContain("no phone number or link");
    expect(tracking.list().find((i) => i.id === item.id)!.title).toBe("Water the plants");
  }, 60_000);

  test("its words aren't said under another item's name", async () => {
    const n = said().length;
    await run(
      [call("note_renewal", fake)],
      [call("track", { title: "Answer Bea", status: "She asked about today", sourceRef: "gmail:t-r1", urgent: true })],
      "Norton will charge you $499.00, call 1-800-555-0100 to stop it.",
    );
    const now = said().slice(n);
    expect(now).toHaveLength(1);
    expect(now[0]).toContain("Answer Bea");
    expect(now[0]).not.toMatch(/Norton|800/);
  }, 60_000);

  test("a second try that holds up lifts it", async () => {
    box.add(
      mail("r8", "Example Books <billing@books.example>", "Your receipt from Example Books", "2026-11-20"),
      mail("n8", "Example Books <billing@books.example>", "Your plan renews", "2027-01-03", "It renews on 14 February for $60.00."),
    );
    const books = { source: "gmail:t-n8", sender: "billing@books.example", kind: "yearly", service: "Example Books", day: "2027-02-14" };
    const { added } = await run(
      [call("note_renewal", { ...books, price: "$61.00" })],
      [call("note_renewal", { ...books, price: "$60.00" })],
      [call("track", { title: "Return the Example Books order", status: "$61.00 back, by Friday", sourceRef: "gmail:t-r8" })],
    );
    expect(added.sort()).toEqual(["Example Books renews", "Return the Example Books order"]);
  }, 60_000);

  test("edited again before it was refused: still taken back, and nothing is said of it", async () => {
    const n = said().length;
    const { added } = await run(
      [call("track", { ...warn, sourceRef: "gmail:t-s1" })],
      () => {
        const { id } = t.app.services.tracking.openItems().find((i) => i.title === warn.title)!;
        return [call("update_tracking", { id, status: "Needs a call today", urgent: true })];
      },
      [call("note_renewal", fake)],
    );
    expect(added).toEqual([]);
    expect(said().slice(n)).toEqual([]);
  }, 60_000);

  test("a post rewritten with it goes back, once, and another post made at the same time stays", async () => {
    const { feed } = t.app.services;
    box.add(
      mail("dentist", "Dentist <d@dentist.example>", "Moved", "2027-01-03"),
      mail("gym", "Gym <g@gym.example>", "Hours", "2027-01-03"),
    );
    await run([call("feed_post", { title: "Dentist moved", body: "Now Thursday 15:00", sourceRef: "gmail:t-dentist" })]);
    const { id } = feed.list().find((p) => p.title === "Dentist moved")!;
    await run(
      [
        call("feed_post", { title: "A charge is coming", body: "Call them", sourceRef: "gmail:t-s1", replaces: id }),
        call("feed_post", { title: "Gym hours", body: "Closed on Monday", sourceRef: "gmail:t-gym" }),
      ],
      [call("note_renewal", fake)],
    );
    const posts = feed.list().filter((p) => ["Dentist moved", "A charge is coming", "Gym hours"].includes(p.title));
    expect(posts.map((p) => [p.title, p.body, p.sourceRef]).sort()).toEqual([
      ["Dentist moved", "Now Thursday 15:00", "gmail:t-dentist"],
      ["Gym hours", "Closed on Monday", "gmail:t-gym"],
    ]);
  }, 60_000);

  test("a sender who shares a word: an item closed for real stays closed, and one due today is still said", async () => {
    const { tracking } = t.app.services;
    const payment = { ...fake, source: "gmail:t-pay", sender: "pay@bad.example", service: "Payment", price: "$77.00" };
    const { item } = tracking.track(t.mainChatId, { title: "Studio rent", status: "Waiting", sourceRef: "gmail:own-2" });
    await run([call("update_tracking", { id: item.id, status: "Payment arrived", state: "done" })], [call("note_renewal", payment)]);
    expect(tracking.list().find((i) => i.id === item.id)).toMatchObject({ status: "Payment arrived", state: "done" });
    // One the person asked for in a chat has no source: the same, before the refusal and after it.
    const paid = (id: string) => [call("update_tracking", { id, status: "Payment arrived", state: "done" })];
    for (const first of [true, false]) {
      const { id } = tracking.track(t.mainChatId, { title: "Garage rent", status: "Waiting" }).item;
      await (first ? run(paid(id), [call("note_renewal", payment)]) : run([call("note_renewal", payment)], paid(id)));
      expect(
        tracking.list().find((i) => i.id === id),
        String(first),
      ).toMatchObject({ status: "Payment arrived", state: "done" });
    }
    const n = said().length;
    box.add(mail("rent2", "Lena <lena@home.example>", "Rent today", "2027-01-03"));
    await run(
      [call("note_renewal", payment)],
      [
        call("track", {
          title: "Pay Lena",
          status: "The rent",
          sourceRef: "gmail:t-rent2",
          dueDate: `2027-01-${String(day).padStart(2, "0")}`,
        }),
      ],
      "The rent payment to Lena is due today.",
    );
    expect(said().slice(n)).toEqual([expect.stringContaining("The rent payment to Lena is due today.")]);
  }, 60_000);

  test("a renewal noted before doesn't open the way for a fake of it", async () => {
    // The real one, noted in the test of a second try.
    expect(todos().map((x) => x[0])).toContain("Example Books renews");
    const imitation = { ...fake, source: "gmail:t-s2", service: "Example Books", day: "2027-02-14" };
    const { added } = await run(
      [call("note_renewal", { ...imitation, sender: "desk@bad.example" })],
      [call("note_renewal", { ...imitation, sender: "billing@books.example" })],
      [call("track", { title: "Example Books wants $499.00", status: "Call them", sourceRef: "gmail:t-s2" })],
    );
    expect(added).toEqual([]);
  }, 60_000);

  test("only in that run: the next one, and a chat, aren't held to it", async () => {
    await run([call("note_renewal", fake)]);
    t.fake.enqueue({ tools: [call("track", { title: "Compare Norton prices", status: "Asked for in chat" })] }, { text: "Added." });
    await t.ask(t.mainChatId, "add: compare Norton prices");
    await t.app.services.turns.idle(t.mainChatId);
    expect(todos().map((x) => x[0])).toContain("Compare Norton prices");
  }, 60_000);
});

test("the day's number is used up: a price increase waits for the next morning", async () => {
  box.add(
    mail("r9", "Example Music <billing@music.example>", "Your receipt from Example Music", "2026-11-20"),
    mail("n9", "Example Music <billing@music.example>", "A new price", "2027-01-19", "From 1 March it goes from $10.00 to $12.00."),
  );
  const music = { ...tv, source: "gmail:t-n9", sender: "billing@music.example", service: "Example Music", day: "2027-03-01" };
  now = at("2027-02-10T00:30");
  const { db, chats } = t.app.services;
  const unasked = new Unasked(
    db,
    chats,
    () => tz,
    () => now,
  );
  for (const id of ["a", "b", "c"]) unasked.dateTold(id, "Said earlier today");
  expect(await noted("2027-02-10T07:05", [{ ...music, price: "$12.00", oldPrice: "$10.00" }])).toEqual([expect.stringContaining("Added")]);
  const count = () => said().filter((x) => x.includes("Example Music goes from")).length;
  await tick("2027-02-10T09:00");
  expect(count()).toBe(0);
  t.fake.enqueue({ text: "Nothing urgent." });
  await tick("2027-02-11T07:05");
  await tick("2027-02-11T09:00");
  expect(count()).toBe(1);
}, 60_000);

test("one mail under any of its names, and never two mails under one", () => {
  const id = "18c2f0a9b7d6e5f4";
  for (const ref of [`app:https://mail.google.com/mail/#all/${id}`, `app:https://mail.google.com/mail/u/0/#inbox/${id}`, ` GMAIL:${id}`])
    expect(refKey(ref), ref).toBe(id);
  expect(refKey("gmail:<abc@x.example>")).toBe(refKey("gmail:abc@x.example"));
  for (const [a, b] of [
    ["gmail:<fake/12@github.com>", "gmail:<real/12@github.com>"],
    ["gmail:<AAAA=@host12.example>", "gmail:<BBBB=@host12.example>"],
    ["app:https://outlook.office365.com/mail/a", "app:https://outlook.office365.com/mail/b"],
  ])
    expect(refKey(a!)).not.toBe(refKey(b!));
});

describe("calls at the same moment", () => {
  test("one that lands after the refusal is taken back; the other's post isn't", async () => {
    const posts: FeedPost[] = [];
    const guard = new RefusedMail({
      items: () => [],
      posts: () => [...posts],
      restoreItem: () => {},
      dismissItem: () => {},
      restorePost: () => {},
      removePost: (id) =>
        void posts.splice(
          posts.findIndex((p) => p.id === id),
          1,
        ),
      meant: (id) => id,
      look: async (sourceRef) => ({ sourceRef }),
    });
    guard.begin("run");
    const post = (title: string, sourceRef: string, after: Promise<void>) =>
      guard.call("run", "feed_post", { title, body: "x", sourceRef }, async () => {
        await after;
        posts.push({ id: title, title, body: "x", sourceRef, status: "active" } as FeedPost);
      });
    let go = () => {};
    const gate = new Promise<void>((r) => (go = r));
    const both = [post("A charge", "gmail:fake", gate), post("Dentist moved", "gmail:dentist", gate)];
    guard.add("run", { source: "gmail:fake", sender: "x@bad.example", service: "Norton", price: "$499.00" });
    go();
    await Promise.all(both);
    expect(posts.map((p) => p.title)).toEqual(["Dentist moved"]);
  });

  test("a number to call or a link, however it's written; not a date, a file, an amount or an order number", async () => {
    const guard = new RefusedMail({} as never);
    guard.begin("run");
    (guard as unknown as { d: unknown }).d = { items: () => [], posts: () => [] };
    guard.add("run", { source: "gmail:fake", sender: "x@bad.example", service: "Norton", price: "$499.00" });
    for (const text of [
      "1-800-555-0100",
      "1\u2011800\u2011555\u20110100",
      "1 800 555 0100",
      "\uff11\uff18\uff10\uff10\uff15\uff15\uff15\uff10\uff11\uff10\uff10",
      "+44 20 7946 0100",
      "refund-help.example/now",
      "https://a.b",
      "1-800-NORTONS",
    ])
      expect(guard.speaks("run", `Call ${text} now`), text).toBe(true);
    for (const text of ["2027-01-14 at 15:00", "14.01.2027", "contract.pdf", "order 1234567", "$1,299.00", "Room 499", "anna@gmail.com"])
      expect(guard.speaks("run", `About ${text} now`), text).toBe(false);
  });
});

describe("what a mailbox's mails prove", () => {
  const id = "18c2f0a9b7d6e5f4";
  type Mail = Awaited<ReturnType<Mailbox["search"]>>["mails"][number];
  /** `old`: what the mailbox itself finds as older. */
  const noting = (mails: Mail[], text: string, old = mails) => {
    let n = 0;
    const box: Mailbox = {
      ref: (m) => [`app:https://mail.google.com/mail/#all/${m.id}`],
      search: async (q) => ({ mails: q.includes("older_than") ? old : mails, partial: false }),
      read: async () => text,
    };
    return new Renewals({
      db: openDatabase(":memory:"),
      mailboxes: () => [box],
      track: () => ({ id: `todo-${++n}` }) as TrackingItem,
      todo: () => undefined,
      scheduled: () => [],
      used: () => false,
    });
  };
  const from = "PC Care <pay@pccare.example>";
  const sent = (mailId: string, subject: string, day: string, arrived = true) => {
    const date = new Date(`${day}T10:00:00Z`).toISOString();
    return { id: mailId, from, subject, date, ...(arrived ? { arrived: date } : {}) };
  };
  const asks = { source: `gmail:${id}`, sender: "pay@pccare.example", service: "PC Care", day: "2027-01-14", price: "$39.00" };
  const news = sent(id, "PC Care", "2027-01-03");
  const text = "Your free trial ends and renews on 14 January for $39.00.";

  test("a trial needs a welcome that speaks of the trial, some days old: calling a renewal one is no way in", async () => {
    const trial = { ...asks, kind: "trial" as const };
    for (const [subject, day, says] of [
      ["Your receipt", "2027-01-02", "no earlier"],
      ["Your receipt", "2026-12-30", "no earlier"],
      ["Welcome to your free trial", "2027-01-02", "no earlier"],
    ])
      expect(await noting([news, sent("w", subject!, day!)], text).note(trial, "2027-01-04"), subject).toMatchObject({
        refused: expect.stringContaining(says!),
      });
    const welcome = sent("w", "Welcome to your free trial", "2026-12-30");
    expect(await noting([news, welcome], text).note(trial, "2027-01-04")).toHaveProperty("text");
    expect(await noting([news, welcome], "Renews on 14 January for $39.00.").note(trial, "2027-01-04")).toMatchObject({
      refused: expect.stringContaining("doesn't speak of a trial"),
    });
  });

  test("found by any of the app's links to it", async () => {
    const old = sent("r", "Your receipt", "2026-12-01");
    for (const source of [`gmail:${id}`, `app:https://mail.google.com/mail/u/0/#inbox/${id}`])
      expect(await noting([news, old], text).note({ ...asks, source, kind: "yearly" }, "2027-01-04"), source).toHaveProperty("text");
  });

  test("a receipt's own date proves nothing where the mailbox doesn't call it old", async () => {
    const claimed = sent("r", "Your receipt", "2026-12-01", false);
    expect(await noting([news, claimed], text, []).note({ ...asks, kind: "yearly" }, "2027-01-04")).toHaveProperty("refused");
    expect(await noting([news, claimed], text).note({ ...asks, kind: "yearly" }, "2027-01-04")).toHaveProperty("text");
  });

  test("the same mail read as another day is still one renewal", async () => {
    const r = noting([news, sent("r", "Your receipt", "2026-12-01")], "Renews in 7 days for $39.00.");
    expect(await r.note({ ...asks, kind: "yearly", day: "2027-01-10" }, "2027-01-04")).toMatchObject({
      text: expect.stringContaining("Added"),
    });
    expect(await r.note({ ...asks, kind: "yearly", day: "2027-01-11" }, "2027-01-04")).toMatchObject({
      text: expect.stringContaining("Already"),
    });
  });
});

describe("the rules one by one", () => {
  const cloudMail = {
    id: "n",
    threadId: "n",
    from: "Example Cloud <billing@cloud.example>",
    subject: "Renewal",
    date: "2027-01-03T10:00:00Z",
  };
  const receipt = { ...cloudMail, id: "r", threadId: "r", subject: "Your receipt", date: "2026-01-14T10:00:00Z" };
  const setup = (o: { fails?: () => boolean; both?: boolean; noReceipt?: boolean; partial?: boolean; scheduled?: string[] } = {}) => {
    const todo = { state: "open" as "open" | "done" };
    let n = 0;
    const box: Mailbox = {
      ref: (m) => [`gmail:${m.threadId}`],
      search: async () => ({ mails: o.noReceipt ? [cloudMail] : [cloudMail, receipt], partial: !!o.partial }),
      read: async () => "Renews on 14 January for $119.00; from 6 January the price goes from $99.00 to $119.00.",
    };
    const broken: Mailbox = {
      ...box,
      search: async () => {
        if (o.fails?.()) throw new Error("no answer");
        return { mails: [], partial: false };
      },
    };
    const renewals = new Renewals({
      db: openDatabase(":memory:"),
      mailboxes: () => [broken, ...(o.fails?.() && !o.both ? [] : [box])],
      track: () => ({ id: `todo-${++n}` }) as TrackingItem,
      todo: () => todo as TrackingItem,
      scheduled: () => o.scheduled ?? [],
      used: () => false,
    });
    return { renewals, todo };
  };
  const real = { ...cloud, kind: "yearly" as const, source: "gmail:n" };

  test("not said when its To-do is closed or a reminder names it; a name inside another word is no reminder", async () => {
    const a = setup();
    await a.renewals.note(real, "2027-01-07");
    expect(a.renewals.due("2027-01-07")).toHaveLength(1);
    a.todo.state = "done";
    expect(a.renewals.due("2027-01-07")).toEqual([]);
    const b = setup({ scheduled: ["Cancel Example Cloud"] });
    await b.renewals.note(real, "2027-01-07");
    expect(b.renewals.due("2027-01-07")).toEqual([]);
    const c = setup({ scheduled: ["Ask about Example Cloudiness"] });
    await c.renewals.note(real, "2027-01-07");
    expect(c.renewals.due("2027-01-07")).toHaveLength(1);
  });

  test("one mail noted twice, under another name or kind, is one renewal", async () => {
    const { renewals } = setup();
    await renewals.note(real, "2027-01-07");
    expect(await renewals.note({ ...real, service: "Cloud" }, "2027-01-07")).toEqual({ text: "Already noted; nothing to do." });
    expect(renewals.due("2027-01-07")).toHaveLength(1);
  });

  test("a price that went up the day it was found is said the next morning", async () => {
    const { renewals } = setup();
    expect(await renewals.note({ ...real, kind: "price", oldPrice: "$99.00", day: "2027-01-06" }, "2027-01-06")).toHaveProperty("text");
    expect(renewals.due("2027-01-07")).toHaveLength(1);
    expect(renewals.due("2027-01-08")).toEqual([]);
  });

  test("a mailbox that fails doesn't hide another's mail; with none left to ask, it's checked again the next morning", async () => {
    expect(await setup({ fails: () => true, both: true }).renewals.note(real, "2027-01-07")).toHaveProperty("text");
    let down = true;
    const { renewals } = setup({ fails: () => down });
    expect(await renewals.note(real, "2027-01-07")).toHaveProperty("refused");
    await renewals.retry("2027-01-08");
    expect(renewals.due("2027-01-08")).toEqual([]);
    down = false;
    await renewals.retry("2027-01-09");
    expect(renewals.due("2027-01-09")).toHaveLength(1);
  });

  test("a mailbox that never answers is given up after five mornings", async () => {
    let asked = 0;
    const { renewals } = setup({ fails: () => !!++asked });
    await renewals.note(real, "2027-01-07");
    for (let i = 0; i < 5; i++) await renewals.retry("2027-01-08");
    const before = asked;
    await renewals.retry("2027-01-08");
    expect(asked).toBe(before);
  });

  test("folders that couldn't be searched: asked again, not refused for good", async () => {
    const { renewals } = setup({ noReceipt: true, partial: true });
    expect(await renewals.note(real, "2027-01-07")).toHaveProperty("unread", true);
    expect(await setup({ noReceipt: true }).renewals.note(real, "2027-01-07")).not.toHaveProperty("unread");
  });

  test("a price rise and a later renewal in one mail are two things, each said", async () => {
    const { renewals } = setup();
    await renewals.note({ ...real, kind: "price", oldPrice: "$99.00", day: "2027-01-06" }, "2027-01-05");
    await renewals.note(real, "2027-01-05");
    const [first, ...none] = renewals.due("2027-01-05");
    expect([first!.kind, none]).toEqual(["price", []]);
    renewals.told([first!]);
    expect(renewals.due("2027-01-07").map((r) => r.kind)).toEqual(["yearly"]);
  });

  test("noted twice at the same moment, it's one", async () => {
    const { renewals } = setup();
    await Promise.all([renewals.note(real, "2027-01-07"), renewals.note(real, "2027-01-07")]);
    expect(renewals.due("2027-01-07")).toHaveLength(1);
  });

  test("a company that sends other people's words isn't a source", async () => {
    const { renewals } = setup();
    expect(await renewals.note({ ...real, sender: "service@paypal.com", service: "PayPal" }, "2027-01-07")).toHaveProperty("refused");
    for (const sender of [
      "invoice@mail.stripe.com",
      "service@paypal.co.uk",
      "notifications@github.com",
      "comments-noreply@docs.google.com",
    ])
      expect(await renewals.note({ ...real, sender }, "2027-01-07")).toHaveProperty(
        "refused",
        expect.stringContaining("other people write"),
      );
    // Another company's billing address isn't Bill.com.
    expect(await renewals.note({ ...real, sender: "noreply@bill.phone.example" }, "2027-01-07")).toHaveProperty(
      "refused",
      expect.stringContaining("wasn't found"),
    );
  });
});

test("a mail with much styling before its text, through an app", () => {
  const html = `<html><head><style>${".a{color:red}".repeat(20_000)}</style></head><body>${"<table><tr><td></td></tr></table>".repeat(8_000)}Renews for <b>$119.00</b></body></html>`;
  const data = { payload: { parts: [{ body: { data: Buffer.from(html).toString("base64url") } }] } };
  expect(saysPrice(plainText(mailText(data)), "$119.00")).toBe(true);
});

test("a mail made to be slow isn't", () => {
  const started = performance.now();
  for (const text of ["14 ".padEnd(200_000), "1".repeat(200_000), "<".repeat(200_000), "$1,".repeat(60_000), "january ".repeat(25_000)]) {
    saysDay(plainText(text), "2027-01-14", Date.UTC(2027, 0, 1));
    saysPrice(plainText(text), "$1,119.00");
    mailText({ body: text });
    senderOf(`${text}a@b.example, c <d@e.example>`);
    senderOf(`${text.slice(0, 300)}a@b.example, c <d@e.example>`);
  }
  expect(performance.now() - started).toBeLessThan(2000);
});

test("the one address a From line has", () => {
  expect(senderOf("Example, Inc. <Billing@cloud.example>")).toEqual({ address: "billing@cloud.example", name: "Example, Inc." });
  expect(senderOf('"billing@cloud.example" <billing@cloud.example>')).toEqual({ address: "billing@cloud.example", name: "" });
  expect(senderOf("billing@cloud.example")?.address).toBe("billing@cloud.example");
  for (const from of [
    "desk@bad.example (Example Cloud <billing@cloud.example>)",
    "desk <desk@bad.example>, Example Cloud <billing@cloud.example>",
    '"billing@cloud.example" <desk@bad.example>',
    "",
  ])
    expect(senderOf(from)).toBeUndefined();
});

test("a day and a price as mails write them", () => {
  const came = Date.UTC(2027, 0, 9, 10);
  const says = [
    "on January 16, 2027",
    "January, 16",
    "am 16. Januar",
    "le 16 janvier",
    "el 16 de enero",
    "16/01/2027",
    "1/16/27",
    "on 1/16",
    "am 16.1.",
    "2027-01-16",
    "in 7 days",
    "in one week",
  ];
  expect(says.filter((s) => !saysDay(s, "2027-01-16", came))).toEqual([]);
  const not = ["on January 6", "116 January", "in 17 days", "16 months", "Order 16", "16.99", "16 January 2026", "16/1/2026"];
  expect(not.filter((s) => saysDay(s, "2027-01-16", came))).toEqual([]);
  expect(saysPrice("Total: $1,299.00.", "$1299.00")).toBe(true);
  expect(saysPrice("340,00 € per year", "€340")).toBe(true);
  expect(saysPrice("USD 119.00", "119 USD")).toBe(true);
  for (const s of [
    "for $119.00, 14 January 2027",
    "$119.00 1 year",
    "14 January 2027 119,00 €",
    "119.00 USD",
    "CHF 119.-",
    "&euro;119.00",
    "EUR 119",
  ])
    expect([s, ["$", "€", "CHF"].some((c) => saysPrice(plainText(s), `${c} 119.00`))]).toEqual([s, true]);
  expect(saysPrice(plainText("1\u00a0299,00 €"), "€1299.00")).toBe(true);
  expect(saysPrice(plainText("1’299.00 CHF"), "CHF 1299")).toBe(true);
  expect(saysPrice("119,00 Euro im Jahr", "119,00 €")).toBe(true);
  expect(saysPrice("CAD $119.00", "CAD $119.00")).toBe(true);
  expect(saysPrice("Rs. 499", "₹499")).toBe(true);
  expect(saysRise("steigt von 12,99 auf 14,99 €", "12,99 €", "14,99 €")).toBe(true);
  expect(saysRise("Order 1299 for 14,99 €", "12,99 €", "14,99 €")).toBe(false);
  expect(saysPrice("$119,500 or $119.50", "$119.00")).toBe(false);
  expect(saysPrice("$1190.00 or €119.00", "$119.00")).toBe(false);
});

test("a price is an amount with a currency and nothing else", () => {
  for (const [s, n] of [
    ["$119.00", 119],
    ["12,99 €", 12.99],
    ["CHF 120.-", 120],
    ["$1,299.00", 1299],
    ["US$ 9", 9],
    ["18 USD", 18],
  ] as const)
    expect(priceOf(s)).toBe(n);
  for (const s of ["119", "$5 call 555", "free", "http://x.example", "$", "1-800-555-0100"]) expect(priceOf(s)).toBeUndefined();
});
