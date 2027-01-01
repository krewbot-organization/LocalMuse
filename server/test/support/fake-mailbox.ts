import { specialByName } from "../../src/mail/imap-mail.ts";
// An in-memory mail account for e2e tests that don't need real servers (the check-in, the Feed, setup
// cards): a mailbox and a calendar behind the same provider interface IMAP/CalDAV accounts use. It's
// attached to the real server's MailAccounts as an ordinary IMAP account; imap-caldav.test.ts covers the
// real IMAP and CalDAV code against GreenMail and Radicale.
import { newId } from "../../src/core/ids.ts";
import {
  AccountApiError,
  type AccountProvider,
  type CalendarEvent,
  type ChangedEvent,
  type MailMessage,
  type MailSummary,
} from "../../src/mail/types.ts";
import type { TestServer } from "./harness.ts";

export interface FakeMail {
  id: string;
  threadId: string;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string;
  body: string;
  unread?: boolean;
  /** When it came, if its date says otherwise. */
  arrived?: string;
}

export type FakeEvent = Pick<CalendarEvent, "id" | "summary" | "start" | "end"> & Partial<CalendarEvent>;

export class FakeMailbox {
  /** Inbox mail; `seq` is when it arrived (0: before any cursor). */
  readonly mail: Array<FakeMail & { seq: number }> = [];
  readonly events: Array<CalendarEvent & { seq: number }> = [];
  readonly sent: FakeMail[] = [];
  /** Messages moved to another folder, in order (they leave the inbox). */
  readonly moved: Array<{ id: string; to: string }> = [];
  /** Invite answers, in order. */
  readonly answered: Array<{ id: string; answer: string }> = [];
  /** Flags set or cleared, in order. */
  readonly flagged: Array<{ id: string; flagged: boolean }> = [];
  /** The next cursor read says the history is gone (as after a long gap). */
  expire = { mail: false, calendar: false };
  private seq = 0;

  constructor(readonly email: string) {}

  /** Mail already there before KrewBot looked. */
  add(...mail: FakeMail[]) {
    for (const m of mail) this.mail.push({ unread: true, ...m, seq: 0 });
  }
  /** New mail arriving now. */
  deliver(mail: FakeMail) {
    this.mail.push({ unread: true, ...mail, seq: ++this.seq });
  }
  /** The person answers from their own mail app: in Sent, and in the thread. */
  answer(mail: Omit<FakeMail, "from">) {
    this.own.push({ from: this.email, ...mail, seq: ++this.seq });
  }
  private readonly own: Array<FakeMail & { seq: number }> = [];
  /** Adds or changes an event now. */
  private readonly changes = new Map<string, "new" | "moved" | undefined>();
  touchEvent(e: FakeEvent) {
    const full: CalendarEvent & { seq: number } = { allDay: false, attendees: [], status: "confirmed", ...e, seq: ++this.seq };
    const i = this.events.findIndex((x) => x.id === e.id);
    const was = this.events[i];
    this.changes.set(
      e.id,
      !was ? "new" : was.start !== full.start || was.end !== full.end || was.location !== full.location ? "moved" : undefined,
    );
    if (i >= 0) this.events[i] = full;
    else this.events.push(full);
  }
  /** Deleted in the calendar: the next look hears it was cancelled. */
  deleteEvent(id: string) {
    const i = this.events.findIndex((x) => x.id === id);
    this.deleted.push({ ...this.event(id), status: "cancelled", change: "cancelled", seq: ++this.seq });
    this.events.splice(i, 1);
  }
  private readonly deleted: Array<ChangedEvent & { seq: number }> = [];
  /** An event already there before KrewBot looked. */
  addEvent(e: FakeEvent) {
    this.events.push({ allDay: false, attendees: [], status: "confirmed", ...e, seq: 0 });
  }

  private summary(m: FakeMail): MailSummary {
    return {
      id: m.id,
      threadId: m.threadId,
      from: m.from,
      to: m.to,
      subject: m.subject,
      date: m.date,
      ...(m.arrived ? { arrived: m.arrived } : {}),
      snippet: m.body.slice(0, 100),
      unread: !!m.unread,
    };
  }
  private thread(id: string): MailMessage[] {
    const t = [...this.mail, ...this.own].filter((m) => m.threadId === id);
    if (!t.length) throw new AccountApiError(404, `No thread ${id}`);
    return t.map((m) => ({ ...this.summary(m), cc: m.cc ?? "", messageIdHeader: `<${m.id}@test>`, body: m.body }));
  }
  private event(id: string): CalendarEvent {
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new AccountApiError(404, `No event ${id}`);
    const { seq: _, ...rest } = e;
    return rest;
  }

  readonly provider: AccountProvider = {
    searchMail: async (q, max) => {
      // The promises' searches: by address or name, sent mail too, and by subject. Any other gets the newest, whatever it asks.
      const to = /^to:(\S+)/.exec(q)?.[1];
      const from = [...q.matchAll(/from:(\S+)/g)].map((m) => m[1]!.toLowerCase());
      const subjects = [...q.matchAll(/subject:([^\s)]+)/g)].map((m) => m[1]!);
      const all =
        to && /newer_than/.test(q)
          ? this.own.filter((m) => m.to.includes(to))
          : from.length && /newer_than/.test(q)
            ? this.mail.filter(
                (m) =>
                  from.every((w) => m.from.toLowerCase().includes(w)) &&
                  (!subjects.length || subjects.some((w) => m.subject.toLowerCase().includes(w))),
              )
            : this.mail;
      return { messages: all.slice(-max).map((m) => this.summary(m)), unsearched: [] };
    },
    readThread: async (t) => ({ messages: this.thread(t), unsearched: [] }),
    threadInfo: async (t) => {
      const [first] = this.thread(t);
      return { from: first!.from, subject: first!.subject, threadId: first!.threadId };
    },
    searchFiles: async () => undefined,
    openFile: async (id) => {
      throw new AccountApiError(404, `No file in ${id}`);
    },
    createDraft: async () => ({ id: newId() }),
    send: async (m) => {
      this.sent.push({
        id: newId(),
        threadId: m.threadId ?? newId(),
        from: this.email,
        to: m.to.join(", "),
        subject: m.subject ?? "",
        date: "",
        body: m.body,
      });
      return { id: this.sent.at(-1)!.id, threadId: this.sent.at(-1)!.threadId };
    },
    moveMail: async (id, to) => {
      const i = this.mail.findIndex((m) => m.id === id);
      if (i < 0) throw new AccountApiError(404, `No message ${id}`);
      this.mail.splice(i, 1);
      this.moved.push({ id, to });
      return { id: `${to}:${i + 1}` };
    },
    plainFolder: async (to) => to.toLowerCase() === "inbox" || to.toLowerCase() === "archive" || !specialByName(to),
    flagMail: async (id, flagged) => {
      if (!this.mail.some((m) => m.id === id)) throw new AccountApiError(404, `No message ${id}`);
      this.flagged.push({ id, flagged });
    },
    mailCursor: async () => String(this.seq),
    mailAddedSince: async (cursor) => {
      if (this.expire.mail) {
        this.expire.mail = false;
        return "expired";
      }
      const added = this.mail.filter((m) => m.seq > Number(cursor));
      return { messages: added.map((m) => ({ id: m.id, threadId: m.threadId })), historyId: String(this.seq) };
    },
    sentFolder: async () => "Sent",
    mailSince: async (folder, cursor) => ({
      messages:
        cursor === undefined
          ? []
          : (folder === "sent" ? this.own : this.mail)
              .filter((m) => m.seq > Number(cursor))
              .map((m) => ({
                id: m.id,
                threadId: m.threadId,
                at: m.date,
                starts: ![...this.own, ...this.mail].some((o) => o.threadId === m.threadId && o.seq < m.seq),
              })),
      cursor: String(this.seq),
    }),
    mailSummaries: async (ids) => this.mail.filter((m) => ids.includes(m.id)).map((m) => this.summary(m)),
    calendarChanges: async (token) => {
      if (token && this.expire.calendar) {
        this.expire.calendar = false;
        return "expired";
      }
      const changed = this.events.filter((e) => e.seq > Number(token ?? -1));
      const gone = this.deleted.filter((e) => e.seq > Number(token ?? -1)).map(({ seq: _, ...e }) => e);
      return {
        events: [
          ...changed.map((e) => ({ ...this.event(e.id), ...(this.changes.get(e.id) ? { change: this.changes.get(e.id) } : {}) })),
          ...gone,
        ],
        syncToken: String(this.seq),
      };
    },
    listEvents: async () => this.events.map((e) => this.event(e.id)),
    getEvent: async (id) => this.event(id),
    createEvent: async (e) => {
      const id = newId();
      this.touchEvent({ id, summary: e.summary, start: e.start, end: e.end });
      return this.event(id);
    },
    moveEvent: async (id, start, end) => {
      this.touchEvent({ ...this.event(id), start, end });
      return this.event(id);
    },
    respondEvent: async (id, answer) => {
      const e = this.event(id);
      const status = { accept: "accepted", decline: "declined", maybe: "tentative" }[answer];
      this.touchEvent({ ...e, attendees: e.attendees.map((a) => (a.self ? { ...a, responseStatus: status } : a)) });
      this.answered.push({ id, answer });
      return this.event(id);
    },
    cancelEvent: async (id) => {
      this.event(id);
      this.events.splice(
        this.events.findIndex((e) => e.id === id),
        1,
      );
    },
  };
}

/** Adds the mailbox to the server as a connected mail account (no servers to reach). */
export function connectFakeMailbox(t: TestServer, box: FakeMailbox, connectedAt = Date.now()): string {
  const s = t.app.services;
  const id = newId();
  s.db
    .query("INSERT INTO accounts (id, provider, email, scopes, status, connected_at) VALUES (?, 'imap', ?, '', 'ok', ?)")
    .run(id, box.email, connectedAt);
  const ma = s.mailAccounts;
  const real = ma.provider.bind(ma);
  ma.provider = async (accountId) => (accountId === id ? box.provider : real(accountId));
  const account = ma.list().find((a) => a.id === id)!;
  s.events.publish({ type: "account.upserted", account });
  return id;
}
