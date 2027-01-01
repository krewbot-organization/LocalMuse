// What the look in the mail says right before somebody's promise is asked about (promises/arrived.ts): something came, nothing
// did, or it can't be told.
import { expect, test } from "bun:test";
import { gmailBox } from "../../src/connectors/gmail-threads.ts";
import { type MailBox, type ThreadMail, Unread } from "../../src/mail/boxes.ts";
import { toImapSearch } from "../../src/mail/imap-mail.ts";
import { arrived, searches } from "../../src/promises/arrived.ts";
import type { OpenPromise } from "../../src/promises/promises.ts";

const MON = Date.parse("2027-01-04T10:00:00Z");
const THU = Date.parse("2027-01-07T14:00:00Z");
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const ANNA = "Anna Smith <anna@acme.com>";
const PROMISE = {
  id: "p", by: "other", who: "Anna Smith", address: "anna@acme.com", what: "Send the quote", day: "2027-01-06", quote: "x",
  writtenAt: MON, mailId: "one INBOX:1", sourceRef: "gmail:t1", from: "mail", quiet: false, maybeDone: false,
} as unknown as OpenPromise; // prettier-ignore

interface Mail extends ThreadMail {
  threadId: string;
  subject: string;
}
const mail = (o: Partial<Mail>): Mail => ({
  id: "INBOX:2", threadId: "t2", subject: "Hello", from: ANNA, to: "me@x.com", at: MON + 86_400_000, body: "Hi.", files: [], sent: false, ...o,
}); // prettier-ignore
const promise = mail({ id: "INBOX:1", threadId: "t1", at: MON, body: "I'll send the quote on Wednesday." });

function box(id: string, mails: Mail[]): MailBox {
  return {
    id,
    isFrom: () => false,
    ref: (t) => t,
    since: async () => ({ messages: [], cursor: "" }),
    thread: async (t) => mails.filter((m) => m.threadId === t),
    search: async (q) => {
      const [, side, whom] = /^(from|to):"?([^"]+?)"? newer/.exec(q) ?? [];
      const words = [...q.matchAll(/subject:([^\s)]+)/g)].map((m) => m[1]!);
      return mails.filter((m) =>
        side ? (side === "from" ? m.from : m.to).includes(whom!) : words.some((w) => m.subject.toLowerCase().includes(w)),
      );
    },
  };
}
/** `other`: in a second mailbox (the runner puts a callback in place of a value left out). */
const look = (mails: Mail[], other?: unknown) =>
  arrived(PROMISE, [box("one", mails), box("two", Array.isArray(other) ? (other as Mail[]) : [])], THU, dayOf);

test.each<[string, Mail[], Mail[]?]>([
  ["nothing", []],
  ["a mail about something else", [mail({ body: "Lunch tomorrow?" })]],
  ["a stranger's, about something else", [mail({ from: "shop@x.com", files: ["a.pdf"] })]],
  ["the person's own, before the day", [mail({ from: "me@x.com", to: ANNA, sent: true, body: "Looking forward to the quote" })]],
  ["another Anna's file", [mail({ from: "Anna Jones <aj@x.com>", files: ["a.pdf"] })]],
])("still missing: %s", async (_, mails, other) => {
  expect(await look([promise, ...mails], other)).toBe(false);
});

test.each<[string, Mail[], Mail[]?]>([
  ["named in the words", [mail({ body: "The quote went out by post." })]],
  ["a file", [mail({ files: ["scan.pdf"] })]],
  ["in another mailbox", [], [mail({ body: "The quote is on its way" })]],
  ["from an address of theirs not known", [mail({ from: "Anna Smith <anna@home.com>", files: ["scan.pdf"] })]],
  ["a shared file's notice", [mail({ from: '"Anna Smith (via Docs)" <share@docs.com>', body: "Open: https://docs.example/d/1" })]],
  ["a colleague's, in a thread of its own", [mail({ from: "Bob <bob@acme.com>", subject: "Our quote", body: "From Anna." })]],
  ["in the promise's thread within the same second", [mail({ id: "INBOX:3", threadId: "t1", at: MON, body: "Here it is." })]],
  ["more mail than is read", Array.from({ length: 9 }, (_, i) => mail({ id: `INBOX:${i + 5}`, threadId: `n${i}` }))],
])("something came: %s", async (_, mails, other) => {
  expect(await look([promise, ...mails], other)).toBe(true);
});

test("the promise's mail is known by its id, or moved to another folder by its moment; without it nothing can be told", async () => {
  // The search has another moment than the mail itself.
  expect(await look([{ ...promise, at: MON - 5_000 }])).toBe(false);
  expect(await look([{ ...promise, id: "Archive:9" }])).toBe(false);
  expect(look([])).rejects.toBeInstanceOf(Unread);
  expect(arrived(PROMISE, [box("two", [promise])], THU, dayOf)).rejects.toBeInstanceOf(Unread);
  const broken = { ...box("two", []), search: () => Promise.reject(new Unread("down")) };
  expect(arrived(PROMISE, [box("one", [promise]), broken], THU, dayOf)).rejects.toBeInstanceOf(Unread);
});

test("Gmail as an app: an archived mail has no labels and is read all the same", async () => {
  const mails: Record<string, { body: string; at: number; subject: string }> = {
    a1: { body: "I'll send the quote on Wednesday.", at: MON, subject: "Roof" },
    b2: { body: "Lunch tomorrow?", at: MON + 86_400_000, subject: "Lunch" },
  };
  const run = async (slug: string, args: Record<string, unknown>) => {
    if (slug === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID") {
      const m = mails[args.message_id as string]!;
      return { data: { sender: ANNA, to: "me@gmail.com", subject: m.subject, messageText: m.body, internalDate: String(m.at) } };
    }
    const q = String(args.query);
    const hit = Object.entries(mails).filter(([, m]) => (q.includes("subject:") ? q.toLowerCase().includes(m.subject.toLowerCase()) : q.startsWith("from:"))); // prettier-ignore
    // Three seconds on the way: the list has the sender's time only.
    return { data: { messages: hit.map(([id, m]) => ({ messageId: id, threadId: id, sender: ANNA, subject: m.subject, messageTimestamp: new Date(m.at - 3000).toISOString() })) } }; // prettier-ignore
  };
  const gmail = gmailBox("app:1", run, () => THU);
  const p = { ...PROMISE, mailId: "app:1 a1" };
  expect(await arrived(p, [gmail], THU, dayOf)).toBe(false);
  mails.b2!.body = "The quote went out by post.";
  expect(await arrived(p, [gmail], THU, dayOf)).toBe(true);
});

test("what's searched for, as IMAP takes it", () => {
  const q = searches(PROMISE, THU);
  expect(toImapSearch(q.theirs, THU)).toMatchObject({ from: "anna@acme.com", since: expect.any(Date) });
  expect(toImapSearch(q.named!, THU)).toMatchObject({ from: "Anna Smith", since: expect.any(Date) });
  expect(toImapSearch(searches({ ...PROMISE, what: "Send the signed contract" }, THU).about!, THU)).toMatchObject({
    or: [{ subject: "signed" }, { subject: "contract" }],
    since: expect.any(Date),
  });
  expect(searches({ ...PROMISE, who: "Anna" }, THU).named).toBeUndefined();
  expect(searches({ ...PROMISE, who: 'Anna" OR from:x Smith' }, THU).named).not.toContain('" OR');
  expect(() => searches({ ...PROMISE, address: 'a"b@x.com' }, THU)).toThrow(Unread);
});
