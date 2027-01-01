// The Feed's calendar posts on a real calendar server (Radicale in Docker, as in imap-caldav.test.ts) and an account
// connected the way a person does it: a made-up mailbox hides how accounts are stored and how calendars answer.
// Skipped without Docker.
import { createConnection, createServer, type Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { localTime, localToInstant, withOffset } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { dockerAvailable, MailServers, type MailUser } from "../support/mail-servers.ts";

const me: MailUser = { email: "me@example.com", password: "app-pass-1234" };
const tz = "America/New_York";
const DAY = 86_400_000;
const plus = (day: string, n: number) => new Date(Date.parse(`${day}T00:00Z`) + n * DAY).toISOString().slice(0, 10);
// A Sunday a few days from now: what changed in a calendar is read from today on.
const soon = Date.now() + 3 * DAY;
const sunday = plus(withOffset(soon, tz).slice(0, 10), (7 - localTime(soon, tz).weekday) % 7);
const at = (day: string, time: string) => localToInstant(`${day}T${time}`, tz);
let now = at(plus(sunday, -2), "08:00");

const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
const ics = (uid: string, name: string, day: string, from: string, to: string, more: string[] = []) =>
  [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    "BEGIN:VEVENT",
    `UID:${uid}@test`,
    `DTSTAMP:${stamp(Date.now())}`,
    `DTSTART:${stamp(at(day, from))}`,
    `DTEND:${stamp(at(day, to))}`,
    `SUMMARY:${name}`,
    ...more,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
const invited = (answer: string) => [
  "ORGANIZER:mailto:anna@acme.com",
  "ATTENDEE;PARTSTAT=ACCEPTED:mailto:anna@acme.com",
  `ATTENDEE;PARTSTAT=${answer}:mailto:${me.email}`,
];

let t: TestServer;
let servers: MailServers;
/** In front of the calendar server, so that it can go away and come back. */
const gate = { up: true, asked: 0, port: 0, open: new Set<Socket>(), stop: () => {} };

async function put(name: string, event: string | undefined) {
  const r = await fetch(`${servers.caldavUrl}/${encodeURIComponent(me.email)}/calendar/${name}.ics`, {
    method: event ? "PUT" : "DELETE",
    headers: { authorization: `Basic ${btoa(`${me.email}:${me.password}`)}`, "content-type": "text/calendar" },
    body: event,
  });
  if (!r.ok) throw new Error(`${name}: ${r.status}`);
}
const reach = (up: boolean) => {
  gate.up = up;
  if (!up) for (const s of gate.open) s.destroy();
};
const tick = (day: string, time: string) => {
  now = at(day, time);
  return t.app.services.checkIn.tick();
};
/** Every minute, as the server does; returns the times at which the calendar server was asked. */
async function minutes(day: string, from: string, to: string): Promise<string[]> {
  const asked: string[] = [];
  for (let ms = at(day, from); ms <= at(day, to); ms += 60_000) {
    const before = gate.asked;
    now = ms;
    await t.app.services.checkIn.tick();
    if (gate.asked > before) asked.push(withOffset(ms, tz).slice(11, 16));
  }
  return asked;
}
const posts = async () => (await t.host.call("feed.list", {})).posts;
const weeks = async () => (await posts()).filter((p) => p.sourceRef.startsWith("cal:week-"));

describe.skipIf(!dockerAvailable)("the Feed's calendar posts on a real calendar server", () => {
  beforeAll(async () => {
    servers = await MailServers.start([me]);
    await servers.calendar(me, {
      vet: ics("vet", "Vet", plus(sunday, -1), "15:00", "15:30"),
      piano: ics("piano", "Piano", plus(sunday, -1), "17:00", "18:00"),
    });
    await servers.imap(me, (c) => c.mailboxCreate("Drafts"));
    const proxy = createServer((s) => {
      gate.asked++;
      if (!gate.up) return void s.destroy();
      const to = createConnection(servers.caldavPort, "127.0.0.1");
      for (const x of [s, to]) {
        gate.open.add(x);
        x.on("error", () => {});
        x.on("close", () => (gate.open.delete(x), s.destroy(), to.destroy()));
      }
      s.pipe(to).pipe(s);
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    gate.port = (proxy.address() as { port: number }).port;
    gate.stop = () => (reach(false), void proxy.close());
    t = await startTestServer({ clock: () => now });
    t.fake.fallback = () => ({ text: "Nothing urgent." });
    await t.ask(t.mainChatId, "hi", { timeZone: tz });
    await t.host.call("accounts.connectMail", {
      email: me.email,
      password: me.password,
      servers: { ...servers.servers, caldav: `https://127.0.0.1:${gate.port}` },
    });
    // One check-in a day, in the morning: in the afternoon only the week ahead reads the calendar.
    t.app.services.settings.file.update((d) => void (d.checkIn = { ...d.checkIn, enabled: true, startHour: 9, endHour: 10 }));
  }, 120_000);
  afterAll(async () => {
    await t?.stop();
    gate.stop();
    servers?.stop();
  }, 30_000);

  test("a check-in posts what moved, was cancelled or clashes, and not what the calendar shows already", async () => {
    const day = plus(sunday, -1);
    expect(await tick(plus(sunday, -2), "09:05")).toMatchObject({ ran: true, ok: true });
    await put("market", ics("market", "Design market", day, "10:30", "12:00"));
    await put("vet", ics("vet", "Vet", day, "16:00", "16:30"));
    await put("call", ics("call", "Call with Ben", day, "16:15", "17:00"));
    await put("piano", undefined);
    let prompt = "";
    const ref = (name: string) => `cal:${new RegExp(`https:[^\\s\\]]*/${name}\\.ics`).exec(prompt)?.[0]}`;
    const post = (name: string, title: string) => ({
      name: "mcp__krewbot__feed_post",
      input: { title, body: "As of today.", sourceRef: ref(name) },
    });
    t.fake.enqueue(
      (req) => {
        prompt = req.lastUser;
        return { tools: [post("market", "Design market today"), post("vet", "Vet moved to 16:00"), post("piano", "Piano is off")] };
      },
      (req) => {
        expect(req.toolResults.map((r) => r.isError)).toEqual([true, false, false]);
        expect(req.toolResults[0]!.text).toContain("The calendar shows this already");
        return { text: "Nothing urgent." };
      },
    );
    expect(await tick(day, "09:05")).toMatchObject({ ran: true, ok: true });
    expect(prompt).toMatch(/OVERLAPS “(Call with Ben|Vet)”/); // said at one of the two
    expect(prompt).toContain("CANCELLED");
    expect((await posts()).map((p) => p.title).sort()).toEqual(["Piano is off", "Vet moved to 16:00"]);
    // The next one has nothing new to say about them.
    let next = "";
    t.fake.enqueue((req) => ((next = req.lastUser), { text: "Nothing urgent." }));
    expect(await tick(sunday, "09:05")).toMatchObject({ ran: true, ok: true });
    expect(next).not.toContain("OVERLAPS");
    expect(next).not.toContain("CANCELLED");
  }, 60_000);

  test("the week ahead: posted once at 15:00 with what's special in it", async () => {
    const [mon, tue, wed, , fri] = [1, 2, 3, 4, 5].map((n) => plus(sunday, n)) as [string, string, string, string, string];
    await put("choir", ics("choir", "Choir", plus(mon, -28), "19:00", "20:30", ["RRULE:FREQ=WEEKLY;COUNT=5"]));
    await put("parents", ics("parents", "Parents' evening", wed, "18:00", "19:30"));
    await put("marco", ics("marco", "Dinner with Marco", wed, "19:00", "21:00"));
    await put("anna", ics("anna", "Anna's birthday dinner", fri, "19:00", "22:00", invited("NEEDS-ACTION")));
    await put("fair", ics("fair", "Trade fair", tue, "08:00", "20:00", invited("DECLINED")));
    await put("lunch", ics("lunch", "Lunch", tue, "12:00", "13:00"));
    t.app.services.tracking.track(t.mainChatId, { title: "Pay the rent", status: "Due", dueDate: tue });

    await minutes(sunday, "14:30", "15:30");
    expect(await weeks()).toEqual([]); // alpha: not for everyone yet
    t.app.services.settings.file.update((d) => void (d.alpha = { proactive: true }));
    let told = 0;
    t.host.onEvent((e) => void (e.type === "feed.upserted" && e.post.sourceRef.startsWith("cal:week-") && told++));
    expect(await minutes(sunday, "14:30", "14:59")).toEqual([]);
    expect(await minutes(sunday, "15:00", "21:30")).toEqual(["15:00"]);
    const [week, ...more] = await weeks();
    expect(more).toEqual([]);
    expect(told).toBe(1);
    expect(week).toMatchObject({ title: "Your week ahead", sourceRef: `cal:week-${mon}` });
    expect(week!.body).toBe(
      [
        "Wednesday: “Parents' evening” and “Dinner with Marco” overlap.",
        "Still to answer: “Anna's birthday dinner” (Friday).",
        "Due: “Pay the rent” (Tuesday).",
        "Evenings taken: Monday, Wednesday, Friday.",
      ].join("\n"),
    );
  }, 60_000);

  test('"Less like this" ends it, asking in the chat brings it back; an unreachable server is asked until 21:00', async () => {
    for (const n of [7, 14, 21, 28]) {
      const day = plus(sunday, n + 3);
      await put(`a${n}`, ics(`a${n}`, "Choir", day, "13:00", "14:00"));
      await put(`b${n}`, ics(`b${n}`, "Class", day, "13:30", "14:30"));
    }
    const refs = async () => (await weeks()).map((p) => p.sourceRef);
    await t.host.call("feed.lessLikeThis", { id: (await weeks())[0]!.id });
    await tick(plus(sunday, 7), "09:05");
    expect(await minutes(plus(sunday, 7), "15:00", "21:10")).toEqual([]);
    expect(await refs()).not.toContain(`cal:week-${plus(sunday, 8)}`);

    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__settings_update", input: { change: { feed: { weekAhead: true } } } }] },
      { text: "It's back on." },
    );
    await t.ask(t.mainChatId, "post my week ahead again", { timeZone: tz });
    // Away at 15:00, back at 15:40.
    await tick(plus(sunday, 14), "09:05");
    reach(false);
    expect(await minutes(plus(sunday, 14), "15:00", "15:39")).toEqual(["15:00", "15:30"]);
    reach(true);
    expect(await minutes(plus(sunday, 14), "15:40", "21:10")).toEqual(["16:00"]);
    expect(await refs()).toContain(`cal:week-${plus(sunday, 15)}`);

    // Away all evening: asked every half hour, and after 21:00 not anymore.
    await tick(plus(sunday, 21), "09:05");
    reach(false);
    const asked = await minutes(plus(sunday, 21), "15:00", "23:59");
    expect([asked.length, asked[0], asked.at(-1)]).toEqual([12, "15:00", "20:30"]);
    reach(true);
    expect(await minutes(plus(sunday, 22), "00:00", "08:59")).toEqual([]);
    expect(await refs()).not.toContain(`cal:week-${plus(sunday, 22)}`);
    await tick(plus(sunday, 28), "09:05");
    await minutes(plus(sunday, 28), "15:00", "15:05");
    expect(await refs()).toContain(`cal:week-${plus(sunday, 29)}`);
  }, 120_000);
});
