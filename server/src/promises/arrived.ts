// Whether anything about somebody's promise has come, looked up right before the person is asked about it (ask.ts): "I haven't
// seen it yet" has to be true at that moment. Every mailbox is searched, all folders, for what was written since: by them, from
// another address of theirs too (a shared file's notice has their name), to them, and by anybody with the matter in its subject.
// The promise's own thread is read, where a colleague may have answered. What can't be read is no answer: then nothing is asked.
import { mentions, subjectOf } from "../core/said.ts";
import { ownWords } from "../checkin/answered.ts";
import { type FoundMail, type MailBox, Unread } from "../mail/boxes.ts";
import { linksIn } from "./find.ts";
import type { OpenPromise } from "./promises.ts";

/** More mail than this between the two since: they're in touch, and it isn't read through. */
const MAX_MAILS = 8;
const DAY_MS = 86_400_000;

/** What each mailbox is searched for; `named` and `about` only when there's enough to go by. */
export function searches(p: Pick<OpenPromise, "address" | "who" | "what" | "writtenAt">, now: number) {
  if (!/^[^\s"()<>]+@[^\s"()<>]+$/.test(p.address)) throw new Unread("no address to look for");
  const since = `newer_than:${Math.ceil((now - p.writtenAt) / DAY_MS) + 1}d`;
  // A first name alone is many people's.
  const name = p.who.match(/[\p{L}\p{M}'’.-]+/gu) ?? [];
  const words = (
    subjectOf(p.what)
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((w) => w.length > 2)
    .slice(0, 4);
  return {
    theirs: `from:${p.address} ${since}`,
    mine: `to:${p.address} ${since}`,
    named: name.length > 1 && !p.who.includes("@") ? `from:"${name.join(" ")}" ${since}` : undefined,
    about: words.length ? `(${words.map((w) => `subject:${w}`).join(" OR ")}) ${since}` : undefined,
  };
}

/** `dayOf`: the person's day a moment is on. Throws when it can't be told. */
export async function arrived(p: OpenPromise, boxes: MailBox[], now: number, dayOf: (at: number) => string): Promise<boolean> {
  const look = searches(p, now);
  const cut = p.mailId.indexOf(" ");
  const home = boxes.find((b) => b.id === p.mailId.slice(0, cut));
  if (!home) throw new Unread("the promise's mailbox can't be read");
  const found = await Promise.all(
    boxes.map(async (box) => ({
      box,
      theirs: await box.search(look.theirs),
      mine: await box.search(look.mine),
      named: look.named ? await box.search(look.named) : [],
      about: look.about ? await box.search(look.about) : [],
    })),
  );
  const theirMail = found.find((f) => f.box === home)!.theirs;
  // Moved to another folder, a mail has another id: then by its moment.
  const promise = theirMail.find((m) => m.id === p.mailId.slice(cut + 1)) ?? theirMail.find((m) => Math.abs(m.at - p.writtenAt) < 1000);
  if (!promise) throw new Unread("the promise's mail isn't found any more");
  const thread = await home.thread(promise.threadId, promise.id, true);
  const own = thread.find((m) => m.id === promise.id);
  if (!own) throw new Unread("the promise's mail isn't in its thread");
  // In its thread: anything from anybody else, and what the person wrote from that day on. Times may be whole seconds, so another
  // mail may have the same one; a copy of the promise's has its words.
  if (thread.some((m) => m.at >= own.at && m.body !== own.body && (!m.sent || dayOf(m.at) >= p.day))) return true;

  const later = new Map<string, { box: MailBox; m: FoundMail; sent: boolean }>();
  for (const { box, theirs, mine, named, about } of found) {
    const isNew = (m: FoundMail) => m.at >= Math.min(promise.at, p.writtenAt) && !(box === home && m.threadId === promise.threadId);
    if (about.some((m) => isNew(m) && mentions(m.subject, p.what))) return true;
    for (const m of [...theirs, ...named]) if (isNew(m)) later.set(`${box.id} ${m.id}`, { box, m, sent: false });
    for (const m of mine) if (isNew(m) && dayOf(m.at) >= p.day) later.set(`${box.id} ${m.id}`, { box, m, sent: true });
  }
  if (later.size > MAX_MAILS || [...later.values()].some(({ m }) => mentions(m.subject, p.what))) return true;
  for (const { box, m, sent } of later.values()) {
    const mails = await box.thread(m.threadId, m.id, true);
    const mail = mails.find((x) => x.id === m.id);
    if (!mail) throw new Unread("a mail isn't in its thread");
    const bodies = (own: boolean) => mails.filter((x) => x !== mail && x.sent === own).map((x) => x.body);
    const words = ownWords(mail.body, bodies(!mail.sent), bodies(mail.sent)) ?? mail.body;
    if (mentions([words, ...mail.files].join("\n"), p.what)) return true;
    // A file or a link may be it. One that's in the promise's mail too is their signature's.
    if (!sent && (mail.files.length || linksIn(words).some((l) => !own.body.includes(l)))) return true;
  }
  return false;
}
