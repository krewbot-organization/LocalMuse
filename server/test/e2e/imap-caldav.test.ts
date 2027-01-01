// IMAP/SMTP and CalDAV accounts end to end (decisions of 2026-11-08): connecting with an app password, the
// same mail and calendar tools as Google, the approval rules, and the cursors the check-in and Feed use.
// Real servers: GreenMail (IMAP + SMTP) and Radicale (CalDAV) in Docker; skipped without Docker.
import { kvGet, kvSet } from "../../src/db/database.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CalDavCalendar } from "../../src/mail/caldav-calendar.ts";
import type { ToolPart } from "../../src/protocol/models.ts";
import { dockerAvailable, MailServers, type MailUser } from "../support/mail-servers.ts";
import { cli } from "../support/cli.ts";
import { readSecrets, startTestServer, textOf, type TestServer } from "../support/harness.ts";

const me: MailUser = { email: "me@example.com", password: "app-pass-1234" };
const anna: MailUser = { email: "anna@acme.com", password: "anna-pass" };

const STANDUP = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:standup@test
DTSTAMP:20261101T000000Z
DTSTART:20261109T140000Z
DTEND:20261109T141500Z
SUMMARY:Standup
ORGANIZER:mailto:me@example.com
ATTENDEE:mailto:me@example.com
ATTENDEE:mailto:bob@acme.com
END:VEVENT
END:VCALENDAR
`.replace(/\n/g, "\r\n");

// Anna invites me; I haven't answered.
const REVIEW = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:review@test
DTSTAMP:20261101T000000Z
SEQUENCE:3
DTSTART:20261110T150000Z
DTEND:20261110T160000Z
SUMMARY:Design review
ORGANIZER:mailto:anna@acme.com
ATTENDEE;PARTSTAT=ACCEPTED:mailto:anna@acme.com
ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com
END:VEVENT
END:VCALENDAR
`.replace(/\n/g, "\r\n");

let t: TestServer;
let servers: MailServers;

/**
 * Radicale behind a proxy that says it schedules (calendar-auto-schedule, as iCloud does) and, given addresses,
 * answers the principal's calendar-user-address-set with them (Radicale has none). `asked` counts those requests.
 */
function schedulingProxy(addresses?: string[]) {
  const tls = join(import.meta.dir, "..", "fixtures", "mail-tls");
  let asked = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: Bun.file(join(tls, "cert.pem")), key: Bun.file(join(tls, "key.pem")) },
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      if (addresses && req.method === "PROPFIND" && new TextDecoder().decode(body).includes("calendar-user-address-set")) {
        asked++;
        const hrefs = addresses.map((a) => `<d:href>mailto:${a}</d:href>`).join("");
        return new Response(
          `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${url.pathname}</d:href><d:propstat><d:prop><c:calendar-user-address-set>${hrefs}</c:calendar-user-address-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
          { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } },
        );
      }
      const res = await fetch(`${servers.caldavUrl}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body });
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      if (req.method === "OPTIONS") headers.set("dav", `${res.headers.get("dav") ?? "1"}, calendar-auto-schedule`);
      return new Response(await res.arrayBuffer(), { status: res.status, headers });
    },
  });
  return { port: server.port, stop: (force: boolean) => server.stop(force), asked: () => asked };
}

describe.skipIf(!dockerAvailable)("IMAP and CalDAV accounts", () => {
  beforeAll(async () => {
    servers = await MailServers.start([me, anna]);
    await servers.calendar(me, { standup: STANDUP, review: REVIEW });
    await servers.imap(me, (c) => c.mailboxCreate("Drafts"));
    t = await startTestServer({});
  }, 120_000);
  afterAll(async () => {
    await t?.stop();
    servers?.stop();
  }, 30_000);

  const results = (from: number) => t.fake.mainRequests.slice(from).flatMap((r) => r.toolResults.map((x) => x.text));
  const accountId = async () => (await t.host.call("accounts.list", {})).accounts.find((a) => a.email === me.email)!.id;

  test("connecting checks the login; the password goes to the secret store, the servers to the database", async () => {
    await expect(t.host.call("accounts.connectMail", { email: me.email, password: me.password })).rejects.toThrow();
    await expect(t.host.call("accounts.connectMail", { email: me.email, password: "wrong", servers: servers.servers })).rejects.toThrow();
    expect((await t.host.call("accounts.list", {})).accounts).toEqual([]);

    const { account } = await t.host.call("accounts.connectMail", {
      email: "Me@Example.com",
      password: me.password,
      servers: servers.servers,
    });
    expect(account).toMatchObject({ provider: "imap", email: me.email, status: "ok" });
    expect((await t.host.call("accounts.list", {})).accounts).toEqual([account]);
    expect(readSecrets(t.dirs.dataDir)).toContain(me.password);
    const db = t.app.services.db.query("SELECT value FROM kv WHERE key LIKE 'mail.servers.%'").all() as Array<{ value: string }>;
    expect(JSON.stringify(db)).not.toContain(me.password);
    // Whether it has a calendar goes by the servers that were stored.
    const { mailAccounts, db: kv } = t.app.services;
    expect(mailAccounts.hasCalendar(account.id)).toBe(true);
    const stored = kvGet(kv, `mail.servers.${account.id}`)!;
    const { caldav: _, ...mailOnly } = (JSON.parse(stored) as { servers: Record<string, unknown> }).servers;
    kvSet(kv, `mail.servers.${account.id}`, JSON.stringify({ ...JSON.parse(stored), servers: mailOnly }));
    expect(mailAccounts.hasCalendar(account.id)).toBe(false);
    kvSet(kv, `mail.servers.${account.id}`, stored);
  });

  test("from the terminal: `krewbot connect-mail` with the password on stdin", async () => {
    const { caldav } = servers.servers;
    const usage = await cli(t, ["connect-mail", anna.email], anna.password);
    expect(usage.code).toBe(2);
    // Ports other than 993/465 log in after STARTTLS (never in the clear): the servers' plain ports, upgraded.
    const { imap, smtp } = servers.starttlsPorts;
    const args = ["connect-mail", anna.email, "--imap", `127.0.0.1:${imap}`, "--smtp", `127.0.0.1:${smtp}`];
    // Anna has no calendar: the CalDAV server is checked too, and the error says so.
    const noCalendar = await cli(t, [...args, "--caldav", caldav!], anna.password);
    expect(noCalendar.code).not.toBe(0);
    expect(noCalendar.err).toContain("No calendars found");
    const r = await cli(t, args, `${anna.password}\n`);
    expect(r.err).toBe("");
    expect(r.out).toContain(`Connected ${anna.email}`);
    const account = (await t.host.call("accounts.list", {})).accounts.find((a) => a.email === anna.email)!;
    expect(account).toMatchObject({ provider: "imap", status: "ok" });
    expect((await cli(t, ["accounts"])).out).toContain(`${account.id}  ${anna.email}`);
    expect((await cli(t, ["accounts", "rm", account.id])).out).toContain("Removed");
    expect((await t.host.call("accounts.list", {})).accounts.some((a) => a.email === anna.email)).toBe(false);
  });

  test("the agent searches, reads and drafts with the same tools as Google", async () => {
    await servers.deliver(anna, {
      to: me.email,
      subject: "Gripper quote",
      text: "Our quote is 12k, valid until Friday.",
      messageId: "<q1@acme.com>",
    });
    await servers.deliver(anna, { to: me.email, subject: "Lunch?", text: "Thursday works." });
    const before = t.fake.mainRequests.length;
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mail_search", input: { query: "from:anna@acme.com quote is:unread" } }] },
      { tools: [{ name: "mcp__krewbot__mail_read", input: { threadId: "<q1@acme.com>" } }] },
      {
        tools: [
          {
            name: "mcp__krewbot__mail_draft",
            input: { to: [anna.email], threadId: "<q1@acme.com>", body: "Thanks Anna, we'll confirm Monday." },
          },
        ],
      },
      { text: "Drafted." },
    );
    const reply = await t.ask(t.mainChatId, "anything from Acme?");
    const [search, read, draft] = results(before);
    expect(search).toMatch(new RegExp(`\\[${me.email}\\] thread <q1@acme\\.com> message INBOX:\\d+ \\(unread\\)`));
    expect(search).toContain("“Gripper quote”");
    expect(search).not.toContain("Lunch?");
    expect(read).toContain("Our quote is 12k, valid until Friday.");
    expect(read).toMatch(/^Message ID: INBOX:\d+$/m);
    expect(draft).toContain(`Draft saved in ${me.email}`);
    expect(reply.parts.filter((p): p is ToolPart => p.type === "tool").map((p) => p.status)).toEqual(["done", "done", "done"]);

    const raw = await servers.imap(me, async (c) => {
      const lock = await c.getMailboxLock("Drafts");
      try {
        const m = await c.fetchOne("*", { source: true });
        return m ? m.source!.toString() : "";
      } finally {
        lock.release();
      }
    });
    expect(raw).toContain("Subject: Re: Gripper quote");
    expect(raw).toContain("In-Reply-To: <q1@acme.com>");
  }, 60_000);

  test("moving a message puts it in the named folder and out of the inbox", async () => {
    await servers.deliver(anna, { to: me.email, subject: "Flash sale", text: "50% off today." });
    await servers.imap(me, (c) => c.mailboxCreate("Promos"));
    const api = t.app.services.accountsApi;
    const id = await accountId();
    const [hit] = (await api.searchMail(id, 'subject:"Flash sale"', 5)).messages;
    const moved = await api.moveMail(id, hit!.id, "Promos");
    expect(moved.id).toMatch(/^Promos:\d+$/);
    expect((await api.searchMail(id, 'subject:"Flash sale"', 5)).messages.map((m) => m.folder)).toEqual(["Promos"]);
    const subjects = await servers.imap(me, async (c) => {
      const lock = await c.getMailboxLock("Promos");
      try {
        return (await c.fetchAll("1:*", { envelope: true })).map((m) => m.envelope?.subject);
      } finally {
        lock.release();
      }
    });
    expect(subjects).toEqual(["Flash sale"]);
    await expect(api.moveMail(id, moved.id, "No such folder")).rejects.toThrow("No folder");
  }, 60_000);

  test("flagging sets and clears the message's \\Flagged on the server", async () => {
    await servers.deliver(anna, { to: me.email, subject: "Overdue bill", text: "Please pay." });
    const api = t.app.services.accountsApi;
    const id = await accountId();
    const [hit] = (await api.searchMail(id, 'subject:"Overdue bill"', 5)).messages;
    const flags = () =>
      servers.imap(me, async (c) => {
        const lock = await c.getMailboxLock("INBOX");
        try {
          return [
            ...((await c.fetchAll("1:*", { envelope: true, flags: true })).find((m) => m.envelope?.subject === "Overdue bill")?.flags ??
              []),
          ];
        } finally {
          lock.release();
        }
      });
    await api.flagMail(id, hit!.id, true);
    expect(await flags()).toContain("\\Flagged");
    await api.flagMail(id, hit!.id, false);
    expect(await flags()).not.toContain("\\Flagged");
    await expect(api.flagMail(id, "INBOX:99999", true)).rejects.toThrow("No message");
  }, 60_000);

  test("sending waits for approval, then goes out over SMTP once", async () => {
    const send = { to: [anna.email], subject: "PO 4411", body: "Please proceed with the gripper order." };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: send }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = await t.ask(t.mainChatId, "send the PO to Anna");
    expect(textOf(reply)).toMatch(/queued as #\d+/);
    const id = Number(textOf(reply).match(/#(\d+)/)![1]);
    const inbox = () =>
      servers.imap(anna, async (c) => {
        const st = await c.status("INBOX", { messages: true });
        return st ? (st.messages ?? 0) : 0;
      });
    expect(await inbox()).toBe(0);

    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: send }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Sent from"),
      60_000,
    );
    await t.host.call("approvals.decide", { id, decision: "approve" });
    await done;
    await t.app.services.turns.idle(t.mainChatId);
    expect(await inbox()).toBe(1);
  }, 90_000);

  // KrewBot's mail tools sent text only, so files couldn't go.
  test("a file from the workspace goes as an attachment, named on the card; one outside it is refused", async () => {
    const ws = join(t.dirs.userDir, "workspace");
    mkdirSync(join(ws, "files"), { recursive: true });
    writeFileSync(join(ws, "files", "Hive-plan.pdf"), "%PDF-1.4 hive plan");
    writeFileSync(join(t.dirs.userDir, "secret.txt"), "not for mail");
    const outside = { to: [anna.email], subject: "Plan", body: "Attached.", attachments: ["../secret.txt"] };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: outside }] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "send it"))).toContain("is outside your sandbox: bring it in with use_file");

    // The card shows the whole mail, however long: cut, the end of it would go unseen.
    const long = { to: [anna.email], subject: "Notes", body: `${"Notes from the week. ".repeat(40)}The last line.` };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: long }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const longId = Number(textOf(await t.ask(t.mainChatId, "send my notes to Anna")).match(/#(\d+)/)![1]);
    const longCard = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === longId)!;
    expect(longCard.action).toEndWith("The last line.");
    await t.host.call("approvals.decide", { id: longId, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);

    // An invite's place and notes go to the people invited: on its card too.
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const invite = {
      summary: "Planning",
      start: `${day}T09:00`,
      end: `${day}T10:00`,
      attendees: [anna.email],
      location: "Room 4",
      description: `${"Agenda item. ".repeat(30)}Bring the numbers.`,
    };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__calendar_create", input: invite }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const inviteId = Number(textOf(await t.ask(t.mainChatId, "invite Anna to planning")).match(/#(\d+)/)![1]);
    const inviteCard = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === inviteId)!;
    expect(inviteCard.action).toContain("\nWhere: Room 4\nNotes: Agenda item.");
    expect(inviteCard.action).toEndWith("Bring the numbers.");
    await t.host.call("approvals.decide", { id: inviteId, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);

    const send = { to: [anna.email], subject: "Hive plan", body: "Here is the hive plan.", attachments: ["files/Hive-plan.pdf"] };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: send }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = await t.ask(t.mainChatId, "send the plan to Anna");
    const id = Number(textOf(reply).match(/#(\d+)/)![1]);
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === id)!;
    expect(card.action).toContain("Attached: files/Hive-plan.pdf (1 KB)");
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_send", input: send }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Sent from"),
      60_000,
    );
    await t.host.call("approvals.decide", { id, decision: "approve" });
    await done;
    await t.app.services.turns.idle(t.mainChatId);
    const got = await servers.imap(anna, async (c) => {
      const lock = await c.getMailboxLock("INBOX");
      try {
        const m = (await c.fetchAll("1:*", { envelope: true, bodyStructure: true })).find((x) => x.envelope?.subject === "Hive plan");
        return JSON.stringify(m?.bodyStructure ?? {});
      } finally {
        lock.release();
      }
    });
    expect(got).toContain("Hive-plan.pdf");
  }, 90_000);

  // Three words were searched as one phrase, and OR wasn't understood, so the mail was never found.
  test("search: every word must appear, not as one phrase; a OR b finds either; an empty search says how to widen it", async () => {
    await servers.deliver(anna, {
      to: me.email,
      subject: "Violin repair ZL40",
      text: "Your violin is on shelf 4 of the Winterfold workroom",
    });
    const api = t.app.services.accountsApi;
    const id = await accountId();
    const subjects = async (q: string) => (await api.searchMail(id, q, 10)).messages.map((m) => m.subject);
    expect(await subjects("workroom violin")).toEqual(["Violin repair ZL40"]);
    expect(await subjects("workroom violin repair")).toEqual(["Violin repair ZL40"]);
    expect(await subjects("violin estimate workroom")).toEqual([]);
    expect(await subjects("cello OR Winterfold")).toEqual(["Violin repair ZL40"]);
    expect(await subjects("cello OR mandolin")).toEqual([]);
    expect(await subjects('"shelf 4" OR cellar violin')).toEqual(["Violin repair ZL40"]);
    // Between operators too: it was sent as the word "OR".
    expect(await subjects(`from:nobody@example.com OR to:${me.email} subject:ZL40`)).toEqual(["Violin repair ZL40"]);

    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_search", input: { query: "violin estimate workroom" } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    // With no email found, it also looked inside attachments (said on the next line), and found nothing there either;
    // then it searched the key words one at a time, and one found the mail.
    const said = textOf(await t.ask(t.mainChatId, "find my violin mail"));
    expect(said).toStartWith(
      "No matching email. Every word must appear (or one of a OR b): try one or two key words, such as “estimate” or “workroom”.\n",
    );
    expect(said).toContain("\nNo mail has all the words. Mail with “estimate” or “workroom”:\n- [");
    expect(said).toContain("“Violin repair ZL40”");
    // Mail was found that way: not told as an empty search.
    expect(said).not.toContain("It could also be in:");
  }, 60_000);

  test("calendar: own events change freely; changes that notify others ask", async () => {
    const before = t.fake.mainRequests.length;
    t.fake.enqueue(
      // Local times are the user's (New York), not the server's.
      { tools: [{ name: "mcp__krewbot__calendar_list", input: { from: "2026-11-09T09:00", to: "2026-11-09T09:30" } }] },
      {
        tools: [
          { name: "mcp__krewbot__calendar_create", input: { summary: "Focus time", start: "2026-11-09T14:00", end: "2026-11-09T16:00" } },
        ],
      },
      { text: "Done." },
    );
    await t.ask(t.mainChatId, "plan my monday", { timeZone: "America/New_York" });
    const [list = "", focus = ""] = results(before);
    expect(list).toContain("“Standup”");
    expect(list).toContain("with bob@acme.com");
    expect(focus).toContain("Created");
    expect((await servers.events(me)).some((e) => e.includes("SUMMARY:Focus time") && e.includes("DTSTART:20261109T190000Z"))).toBe(true);

    const standupId = list.match(/event id (\S+): “Standup”/)![1]!;
    const focusId = focus.match(/event id (\S+): “Focus time”/)![1]!;
    t.fake.enqueue(
      {
        tools: [{ name: "mcp__krewbot__calendar_move", input: { eventId: standupId, start: "2026-11-09T10:00", end: "2026-11-09T10:15" } }],
      },
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    expect(textOf(await t.ask(t.mainChatId, "move standup", { timeZone: "America/New_York" }))).toMatch(/queued as #\d+/);
    expect((await servers.events(me)).find((e) => e.includes("Standup"))).toContain("DTSTART:20261109T140000Z");

    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__calendar_cancel", input: { eventId: focusId } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "cancel focus time"))).toBe("Cancelled “Focus time”.");
    expect((await servers.events(me)).some((e) => e.includes("Focus time"))).toBe(false);
  }, 90_000);

  test("what the person sent: their own answer, in the thread it answers, and no one else's mail", async () => {
    const api = t.app.services.accountsApi;
    const id = await accountId();
    await servers.deliver(anna, { to: me.email, subject: "Venue", text: "Could you confirm the venue?" });
    const [asked] = (await api.searchMail(id, "subject:Venue", 5)).messages;
    // Without a Sent folder there's nothing to see.
    expect((await api.mailSince(id, "sent")).messages).toEqual([]);
    await servers.imap(me, (c) => c.mailboxCreate("Sent"));
    const start = await api.mailSince(id, "sent");
    expect(start.messages).toEqual([]);
    expect((await api.mailSince(id, "sent", start.cursor)).messages).toEqual([]);
    await api.send(id, { to: [anna.email], body: "Yes, confirmed.", threadId: asked!.threadId });
    await servers.deliver(anna, { to: me.email, subject: "Another", text: "Hi" });
    const { messages, cursor } = await api.mailSince(id, "sent", start.cursor);
    expect(messages.map((m) => m.threadId)).toEqual([asked!.threadId]);
    expect(Math.abs(Date.parse(messages[0]!.at) - Date.now())).toBeLessThan(60_000);
    const thread = (await api.readThread(id, asked!.threadId)).messages;
    expect(thread.find((m) => m.id === messages[0]!.id)?.body).toContain("Yes, confirmed.");
    expect((await api.mailSince(id, "sent", cursor)).messages).toEqual([]);
    // The folder was made anew: from now on, not everything in it.
    expect((await api.mailSince(id, "sent", `1${cursor}`)).messages).toEqual([]);
  }, 60_000);

  test("the check-in and the Feed see new mail and calendar changes through the same cursors", async () => {
    const api = t.app.services.accountsApi;
    const id = await accountId();
    const cursor = await api.mailHistoryId(id);
    const first = await api.calendarChanges(id);
    if (first === "expired") throw new Error("a fresh calendar cursor expired");
    await servers.deliver(anna, { to: me.email, subject: "Invoice 77", text: "Attached." });
    const added = await api.mailAddedSince(id, cursor);
    expect(added).not.toBe("expired");
    if (added === "expired") return;
    const summaries = await api.mailSummaries(
      id,
      added.messages.map((m) => m.id),
    );
    expect(summaries.map((m) => m.subject)).toEqual(["Invoice 77"]);

    // Tomorrow: a fixed date would fall into the past and out of what the calendar reports.
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    t.fake.enqueue(
      {
        tools: [{ name: "mcp__krewbot__calendar_create", input: { summary: "Dentist", start: `${day}T09:00`, end: `${day}T10:00` } }],
      },
      { text: "ok" },
    );
    await t.ask(t.mainChatId, "dentist thursday 9", { timeZone: "America/New_York" });
    const changes = await api.calendarChanges(id, first.syncToken);
    expect(changes).not.toBe("expired");
    if (changes === "expired") return;
    expect(changes.events.map((e) => e.summary)).toContain("Dentist");

    // Moved beyond the months it looks at: still on the server, so moved. Deleted: cancelled.
    const looked = async (token: string) => {
      const r = await api.calendarChanges(id, token);
      if (r === "expired") throw new Error("expired");
      return r;
    };
    const { id: dentist } = changes.events.find((e) => e.summary === "Dentist")!;
    const far = new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10);
    await api.moveEvent(id, dentist, `${far}T14:00:00.000Z`, `${far}T15:00:00.000Z`, "UTC");
    const moved = await looked(changes.syncToken);
    expect(moved.events).toMatchObject([{ id: dentist, change: "moved", start: `${far}T14:00:00.000Z` }]);
    await api.moveEvent(id, dentist, `${day}T14:00:00.000Z`, `${day}T15:00:00.000Z`, "UTC");
    const back = await looked(moved.syncToken);
    await api.cancelEvent(id, dentist);
    expect(await api.getEvent(id, dentist).catch((err) => (err as { status?: number }).status)).toBe(404);
    expect((await looked(back.syncToken)).events).toMatchObject([{ id: dentist, summary: "Dentist", change: "cancelled" }]);
  }, 60_000);

  test("answering an invite: refused where the server wouldn't tell the organizer; through one that does, only my answer changes", async () => {
    const review = async () => (await servers.events(me)).find((e) => e.includes("Design review"))!.replace(/\n /g, "");
    const before = t.fake.mainRequests.length;
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__calendar_list", input: { from: "2026-11-10T00:00:00Z", to: "2026-11-11T00:00:00Z" } }] },
      { text: "ok" },
    );
    await t.ask(t.mainChatId, "anything to answer?");
    const [list = ""] = results(before);
    expect(list).toContain("“Design review”");
    expect(list).toContain("[invite: needs-action]");
    const eventId = list.match(/event id (\S+): “Design review”/)![1]!;

    // Radicale doesn't do scheduling (no calendar-auto-schedule): approved, but refused, and nothing changes.
    const respond = { tools: [{ name: "mcp__krewbot__calendar_respond", input: { eventId, answer: "accept" } }] };
    t.fake.enqueue(respond, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await t.ask(t.mainChatId, "accept it", { timeZone: "America/New_York" }))).toMatch(/queued as #\d+/);
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toBe("Accept “Design review” (Tue 10 Nov, 10:00) as me@example.com (notifies anna@acme.com)");
    const after = t.fake.mainRequests.length;
    t.fake.enqueue(respond, { text: "ok" });
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(results(after).join("\n")).toContain("doesn't send answers to organizers");
    expect(await review()).toContain("PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com");

    // The same server behind one that says it schedules (as iCloud does).
    const proxy = schedulingProxy();
    try {
      const cal = new CalDavCalendar({
        serverUrl: `https://127.0.0.1:${proxy.port}`,
        username: me.email,
        password: me.password,
        email: me.email,
      });
      const [ev] = await cal.listEvents({ from: "2026-11-10T00:00:00Z", to: "2026-11-11T00:00:00Z", query: "Design review" });
      const saved = await cal.respondEvent(ev!.id, "decline");
      expect(saved.attendees.find((a) => a.self)!.responseStatus).toBe("declined");
      const data = await review();
      expect(data).toContain("PARTSTAT=DECLINED:mailto:me@example.com");
      expect(data).not.toContain("RSVP=TRUE");
      expect(data).toContain("PARTSTAT=ACCEPTED:mailto:anna@acme.com");
      expect(data).toContain("SEQUENCE:3");
    } finally {
      await proxy.stop(true);
    }
  }, 60_000);

  test("an invite to another of my addresses (the server's calendar-user-address-set) is mine to answer", async () => {
    const auth = `Basic ${btoa(`${me.email}:${me.password}`)}`;
    const put = await fetch(`${servers.caldavUrl}/${encodeURIComponent(me.email)}/calendar/offsite.ics`, {
      method: "PUT",
      headers: { authorization: auth, "content-type": "text/calendar" },
      body: REVIEW.replace("review@test", "offsite@test")
        .replace("Design review", "Offsite")
        .replace("mailto:me@example.com", "mailto:Work@Acme.com"),
    });
    expect(put.ok).toBe(true);
    const proxy = schedulingProxy([me.email, "work@acme.com"]);
    try {
      const cal = new CalDavCalendar({
        serverUrl: `https://127.0.0.1:${proxy.port}`,
        username: me.email,
        password: me.password,
        email: me.email,
      });
      const [ev] = await cal.listEvents({ from: "2026-11-10T00:00:00Z", to: "2026-11-11T00:00:00Z", query: "Offsite" });
      expect(ev!.attendees.find((a) => a.self)).toEqual({ email: "Work@Acme.com", self: true, responseStatus: "needs-action" });
      await cal.respondEvent(ev!.id, "accept");
      const data = (await servers.events(me)).find((e) => e.includes("Offsite"))!.replace(/\n /g, "");
      expect(data).toContain("PARTSTAT=ACCEPTED:mailto:Work@Acme.com");
      // Asked once for this server and login, then kept.
      expect(proxy.asked()).toBe(1);
    } finally {
      await proxy.stop(true);
    }
  }, 60_000);

  test("removing the account deletes its password", async () => {
    await t.host.call("accounts.remove", { id: await accountId() });
    expect((await t.host.call("accounts.list", {})).accounts).toEqual([]);
    expect(readSecrets(t.dirs.dataDir)).not.toContain(me.password);
  });
});
