// Whether anything about somebody's promise has come, looked up right before the person is asked about it (ask.ts): "I haven't
// seen it yet" has to be true at that moment. Every mailbox is searched, all folders, for what was written to and by them since,
// and the promise's own thread is read, where a colleague may have answered. What can't be read is no answer: then nothing is asked.
import { mentions } from "../core/said.ts";
import { ownWords } from "../checkin/answered.ts";
import { type FoundMail, type MailBox, Unread } from "../mail/boxes.ts";
import { linksIn } from "./find.ts";
import type { OpenPromise } from "./promises.ts";

/** More mail than this between the two since: they're in touch, and it isn't read through. */
const MAX_MAILS = 8;
const DAY_MS = 86_400_000;

/** `dayOf`: the person's day a moment is on. Throws when it can't be told. */
export async function arrived(p: OpenPromise, boxes: MailBox[], now: number, dayOf: (at: number) => string): Promise<boolean> {
  if (!/^[^\s"()<>]+@[^\s"()<>]+$/.test(p.address)) throw new Unread("no address to look for");
  const home = boxes.find((b) => b.id === p.mailId.slice(0, p.mailId.indexOf(" ")));
  if (!home) throw new Unread("the promise's mailbox can't be read");
  const since = `newer_than:${Math.ceil((now - p.writtenAt) / DAY_MS) + 1}d`;
  const found = await Promise.all(
    boxes.map(async (box) => ({
      box,
      theirs: await box.search(`from:${p.address} ${since}`),
      mine: await box.search(`to:${p.address} ${since}`),
    })),
  );
  // By its moment: moved to another folder, a mail has another id.
  const isPromise = (m: FoundMail) => Math.abs(m.at - p.writtenAt) < 1000;
  const promise = found.find((f) => f.box === home)!.theirs.find(isPromise);
  if (!promise) throw new Unread("the promise's mail isn't found any more");
  const thread = await home.thread(promise.threadId, promise.id);
  const said = thread.find((m) => m.id === promise.id)?.body ?? "";
  // In its thread: anything from anybody else, and what the person wrote from that day on.
  if (thread.some((m) => m.at > p.writtenAt + 999 && (!m.sent || dayOf(m.at) >= p.day))) return true;

  const inThread = (box: MailBox, m: FoundMail) => box === home && m.threadId === promise.threadId;
  const later = found.flatMap(({ box, theirs, mine }) =>
    [
      ...theirs.filter((m) => m.at > p.writtenAt && !isPromise(m)).map((m) => ({ box, m, sent: false })),
      ...mine.filter((m) => dayOf(m.at) >= p.day).map((m) => ({ box, m, sent: true })),
    ].filter((x) => !inThread(box, x.m)),
  );
  if (later.length > MAX_MAILS || later.some(({ m }) => mentions(m.subject, p.what))) return true;
  for (const { box, m, sent } of later) {
    const mails = await box.thread(m.threadId, m.id);
    const mail = mails.find((x) => x.id === m.id);
    if (!mail) throw new Unread("a mail isn't in its thread");
    const bodies = (own: boolean) => mails.filter((x) => x !== mail && x.sent === own).map((x) => x.body);
    const words = ownWords(mail.body, bodies(!mail.sent), bodies(mail.sent)) ?? mail.body;
    if (mentions([words, ...mail.files].join("\n"), p.what)) return true;
    // A file or a link may be it. One that's in the promise's mail too is their signature's.
    if (!sent && (mail.files.length || linksIn(words).some((l) => !said.includes(l)))) return true;
  }
  return false;
}
