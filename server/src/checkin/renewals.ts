// A yearly plan or a trial about to renew, or a price going up, as a mail says it: what the check-in found, checked by
// the server before it's written anywhere. Fake "your plan renews for $499" mails are common, so one counts only when
// the same address sent a receipt or a welcome before; the words are the server's, name the address, and never hold a
// link or a phone number.
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { addDays } from "../memory/facts.ts";
import type { TrackingItem } from "../protocol/models.ts";
import type { TrackInput } from "../tracking/tracking.ts";
import { refKey } from "./refused-mail.ts";

const log = logger("check-in");
/** A yearly renewal or a trial's end is said this many days ahead: time enough to cancel. */
export const AHEAD_DAYS = 7;
/** The receipt is at least this much older than the mail: a scam's own "receipt" just before it doesn't count. */
const RECEIPT_AGE_MS = 14 * 86_400_000;
/** A trial can be a week long: its welcome mail may be this young, but has to speak of the trial itself. */
const WELCOME_AGE_MS = 3 * 86_400_000;
const TRIAL =
  /(?<!\p{L})(?:trial|try .{0,20}free|free for \d|prova gratuita|periodo di prova|prueba|essai|testphase|testzeitraum|probe(?:abo|zeit|monat|woche)|kostenlos testen|período de teste|avaliação gratuita|teste gr[aá]tis|proefperiode|proefabonnement|provperiod|prøveperiode|okres próbny|zkušební)/iu;
const LOOK_BACK = "400d";
const KEPT = 200;
const KEY = "renewals";
const RETRY = "renewals.retry";
const RETRIES = 5;
/** A mailbox that hangs doesn't hold the morning check-in up for long. */
const RETRY_MS = 60_000;

export type RenewalKind = "yearly" | "trial" | "price";

export interface FoundMail {
  id?: string;
  threadId?: string;
  from: string;
  subject: string;
  date: string;
  snippet?: string;
  folder?: string;
  /** When the mail server took it: `date` is the sender's own word where there's this. */
  arrived?: string;
}

/** One mailbox the server may search without asking. */
export interface Mailbox {
  /** "gmail:<threadId>" for an account's mail, "app:https://mail.google.com/mail/#all/<threadId>" for an app's. */
  ref(m: FoundMail): string[];
  /** `partial`: it couldn't look everywhere. */
  search(query: string, max: number): Promise<{ mails: FoundMail[]; partial: boolean }>;
  /** The whole mail's text; throws when it can't be had now. */
  read(m: FoundMail): Promise<string>;
}

export interface NewRenewal {
  source: string;
  sender: string;
  kind: RenewalKind;
  service: string;
  day: string;
  price: string;
  oldPrice?: string;
}

interface Renewal extends NewRenewal {
  todoId: string;
  told?: boolean;
}

export interface RenewalsDeps {
  db: Db;
  mailboxes(): Mailbox[];
  track(input: TrackInput): TrackingItem;
  todo(id: string): TrackingItem | undefined;
  /** Titles of what's scheduled: a reminder the person already has for it. */
  scheduled(): string[];
  /** The person was messaged about this source already. */
  used(source: string): boolean;
}

const RECEIPT =
  /receipt|invoice|payment|paid|order confirm|welcome|subscription (?:is )?(?:confirmed|active|started)|thanks? (?:you )?for (?:your|subscrib)|rechnung|quittung|beleg|zahlung|willkommen|facture|reçu|paiement|bienvenue|factura|recibo|pago|bienvenid|fattura|ricevuta|pagamento|benvenut|fatura|bem-vind|factuur|betaling|welkom|kvitto|faktura/iu;
/** "$119.00", "US$ 9", "12,99 €", "CHF 120.-", "1.299,00 kr": an amount and its currency, nothing else. */
const PRICE =
  /^(?:[A-Z]{0,3}\s?[$€£¥₹₩]|[A-Z]{3})?\s?(\d{1,3}(?:[.,' ]\d{3})*|\d{1,6})(?:[.,](\d{2}|-))?\s?(?:[$€£¥₹₩]|[A-Z]{3}|kr|zł|Kč)?$/u;
/**
 * Senders whose mails carry a stranger's own words (and name), from the company's address with real receipts behind it:
 * an invoice with "your plan renews for $499" in its note, a comment that mentions the person.
 */
const PASSES_ON =
  /[@.](?:paypal|stripe|squareup|square|intuit|quickbooks|xero|freshbooks|waveapps|zoho|docusign|adobesign|venmo|wise|payoneer|bill|invoicesimple|shopifyemail|facebookmail|calendly|eventbrite)\.(?:[a-z]{2,3}|com?\.[a-z]{2})$|[@.]docs\.google\.com$|^calendar-notification@google\.com$|^notifications@github\.com$/;

/**
 * The one address a From line has, and the name before it: "Example Cloud <billing@cloud.example>" or the address alone.
 * Anything else (two addresses, a comment, another address in the name) is undefined: it's how a stranger looks like someone.
 */
export function senderOf(from: string): { address: string; name: string } | undefined {
  const line = from.slice(0, 400).replace(/\s+/g, " ").trim();
  if (from.length > 400) return undefined;
  const m = /^(?:([^<>]*)<([^\s<>@,;()"]+@[^\s<>@,;()"]+)>|([^\s<>@,;()"]+@[^\s<>@,;()"]+))$/.exec(line);
  if (!m) return undefined;
  const address = (m[2] ?? m[3])!.toLowerCase();
  const name = (m[1] ?? "").replaceAll('"', "").trim();
  if (!name.includes("@")) return { address, name };
  // Many senders have their own address for a name.
  return name.toLowerCase() === address ? { address, name: "" } : undefined;
}

export class Renewals {
  constructor(private readonly d: RenewalsDeps) {}

  /** What the check-in reports: written to To-do when it holds up, else why it doesn't. */
  async note(
    r: NewRenewal,
    today: string,
    retrying = false,
  ): Promise<{ text: string; added?: true } | { refused: string; unread?: true; refs?: string[] }> {
    const service = r.service.replace(/\s+/g, " ").trim();
    if (!plainName(service)) return { refused: "`service` is the service's name only: no address, number or punctuation from the mail." };
    const amount = priceOf(r.price);
    const before = r.oldPrice === undefined ? undefined : priceOf(r.oldPrice);
    if (amount === undefined) return { refused: '`price` is an amount with its currency, like "$119.00".' };
    if (r.kind === "price" && !(before !== undefined && before < amount))
      return { refused: "A price change counts only when it goes up: give `oldPrice` too, as the mail says it." };
    if (addDays(r.day, 0) !== r.day || r.day < today || r.day > addDays(today, 400))
      return { refused: "`day` is the day it renews or changes (YYYY-MM-DD), today or later." };
    const sender = r.sender.trim().toLowerCase();
    // Shown to the person: an address that spells out a phone number isn't.
    if (senderOf(sender)?.address !== sender || sender.replace(/\P{N}/gu, "").length > 6)
      return { refused: "`sender` is the mail's From address." };
    if (PASSES_ON.test(sender)) return { refused: "That company sends mails other people write, so this can't be checked. Leave it off." };
    const plain = { ...r, service, sender, price: r.price.trim(), ...(r.oldPrice ? { oldPrice: r.oldPrice.trim() } : {}) };
    if (this.rows().some((x) => sameThing(x, plain))) return { text: "Already noted; nothing to do." };

    // The mail's own names, once it's found.
    const refs: string[] = [];
    const found = await this.holdsUp(plain, refs);
    if (found === "unread") {
      if (!retrying) this.keepForLater(plain);
      return { refused: "A mailbox couldn't be read just now: KrewBot checks it again tomorrow. Leave it off.", unread: true, refs };
    }
    if (found) return { refused: found, refs };
    // Noted by another call while this one was checked.
    if (this.rows().some((x) => sameThing(x, plain))) return { text: "Already noted; nothing to do." };
    // A second thing in the same mail gets a To-do of its own: the source belongs to the first.
    const first = !this.rows().some((x) => x.source === r.source);
    const item = this.d.track({
      title:
        r.kind === "price" ? `${service} gets more expensive` : r.kind === "trial" ? `${service}: the trial ends` : `${service} renews`,
      status: `${r.kind === "price" ? `From ${plain.oldPrice} to ${plain.price}` : plain.price}, says a mail from ${sender}. Not checked.`,
      dueDate: r.day,
      ...(first ? { sourceRef: r.source } : {}),
    });
    this.save([...this.rows(), { ...plain, todoId: item.id }]);
    return { text: "Added to To-do, with the date and the sender's address. Don't add or post it yourself.", added: true };
  }

  /** Those a mailbox couldn't be asked about, once more; given up after a few mornings. */
  async retry(today: string): Promise<void> {
    const until = Date.now() + RETRY_MS;
    for (const w of this.waiting()) {
      if (Date.now() > until) return;
      const { tries, ...r } = w;
      // Counted before it's asked: a restart in the middle loses nothing, nor tries forever.
      this.wait((all) => all.flatMap((x) => (!sameThing(x, r) ? [x] : tries + 1 < RETRIES ? [{ ...x, tries: tries + 1 }] : [])));
      if (!("unread" in (await this.note(r, today, true)))) this.wait((all) => all.filter((x) => !sameThing(x, r)));
    }
  }

  private wait(change: (all: Array<NewRenewal & { tries: number }>) => Array<NewRenewal & { tries: number }>) {
    kvSet(this.d.db, RETRY, JSON.stringify(change(this.waiting()).slice(-20)));
  }

  private waiting(): Array<NewRenewal & { tries: number }> {
    return JSON.parse(kvGet(this.d.db, RETRY) || "[]") as Array<NewRenewal & { tries: number }>;
  }

  private keepForLater(r: NewRenewal) {
    if (!this.waiting().some((x) => sameThing(x, r))) this.wait((all) => [...all, { ...r, tries: 0 }]);
  }

  /**
   * Why the mail doesn't count, or undefined when it does: it's there, from that address alone, names the service as its
   * sender, says that price and day, and the same address sent a receipt earlier. "unread": a mailbox didn't answer.
   */
  private async holdsUp(r: NewRenewal, refs: string[]): Promise<string | undefined> {
    let unread = false;
    for (const box of this.d.mailboxes()) {
      try {
        const query = `from:${r.sender} newer_than:${LOOK_BACK}`;
        const [latest, older] = [await box.search(query, 50), await box.search(`${query} older_than:${r.kind === "trial" ? 3 : 14}d`, 50)];
        const partial = latest.partial || older.partial;
        const found = [...latest.mails, ...older.mails]
          // By the address itself: a search matches part of a name, and a name can say any address.
          .filter((m) => senderOf(m.from)?.address === r.sender && !/\b(?:spam|junk|trash|bin|deleted)\b/i.test(m.folder ?? ""));
        const mail = found.find((m) => box.ref(m).some((ref) => refKey(ref) === refKey(r.source)));
        if (!mail) {
          unread ||= partial;
          continue;
        }
        refs.push(...box.ref(mail));
        if (!namedBy(r.service, senderOf(mail.from)!)) return "`service` is the sender's own name, as in the mail's From line.";
        const at = cameAt(mail);
        const text = plainText(`${mail.subject}\n${await box.read(mail)}`);
        if (!saysPrice(text, r.price) || (r.kind === "price" && !saysPrice(text, r.oldPrice!) && !saysRise(text, r.oldPrice!, r.price)))
          return "That mail doesn't say this price. Give it as the mail does, or leave it off.";
        if (!saysDay(text, r.day, at)) return "That mail doesn't say this day. Give the day it says, or leave it off.";
        const age = r.kind === "trial" ? WELCOME_AGE_MS : RECEIPT_AGE_MS;
        if (r.kind === "trial" && !TRIAL.test(text)) return "That mail doesn't speak of a trial. Leave it off.";
        // Without the mail server's own time, only one the mailbox itself calls old: a sender can write any date.
        const old = new Set(older.mails.map((m) => m.id));
        const receipt = found.some((m) => {
          const said = `${m.subject} ${m.snippet ?? ""}`;
          return cameAt(m) <= at - age && (m.arrived || old.has(m.id)) && RECEIPT.test(said) && (r.kind !== "trial" || TRIAL.test(said));
        });
        if (receipt) return undefined;
        return partial
          ? "unread"
          : "There's no earlier receipt or welcome mail from that address, so it may be a fake renewal mail. Leave it off: no To-do, no post.";
      } catch (err) {
        log.warn("a mailbox couldn't be searched for a renewal", { error: String(err) });
        unread = true;
      }
    }
    return unread ? "unread" : "That mail wasn't found from that address in the connected mail. Leave it off.";
  }

  /** What to say now, each once: price increases, and yearly plans and trials a week ahead. */
  due(today: string): Renewal[] {
    const scheduled = this.d.scheduled();
    const rows = this.rows();
    return rows.filter(
      (r) =>
        !r.told &&
        // A price that went up the day it was found is said the next morning.
        r.day >= (r.kind === "price" ? addDays(today, -1) : today) &&
        (r.kind === "price" || r.day <= addDays(today, AHEAD_DAYS)) &&
        // Done or dismissed: they know. A reminder of theirs will say it, or a message already has.
        this.d.todo(r.todoId)?.state === "open" &&
        !scheduled.some((s) => hasWords(s, r.service)) &&
        // Its own message about something else in that mail doesn't count.
        (rows.some((x) => x.told && x.source === r.source) || !this.d.used(r.source)),
    );
  }

  told(rows: Renewal[]): void {
    const ids = new Set(rows.map((r) => r.todoId));
    this.save(this.rows().map((r) => (ids.has(r.todoId) ? { ...r, told: true } : r)));
  }

  private rows(): Renewal[] {
    return JSON.parse(kvGet(this.d.db, KEY) ?? "[]") as Renewal[];
  }

  private save(rows: Renewal[]) {
    kvSet(this.d.db, KEY, JSON.stringify(rows.slice(-KEPT)));
  }
}

/** The line after the day ("Example Cloud renews for $119.00, …"); the address as code, which no app makes a link. */
export function renewalLine(r: Pick<Renewal, "service" | "price" | "sender">): string {
  return `${r.service} renews for ${r.price}, says a mail from \`${r.sender}\`. I haven't checked it.`;
}

export function priceLine(r: Pick<Renewal, "service" | "price" | "oldPrice" | "sender">, on: string): string {
  return `Price change: ${r.service} goes from ${r.oldPrice} to ${r.price} on ${on}, says a mail from \`${r.sender}\`. I haven't checked it.`;
}

/** A name with nothing to act on in it: no address, no site, no phone number, nothing long. */
export function plainName(s: string): boolean {
  return (
    s.length >= 2 &&
    s.length <= 40 &&
    /^[\p{L}\p{N}][\p{L}\p{N} &+'’-]*$/u.test(s) &&
    s.replace(/\P{N}/gu, "").length <= 4 &&
    s.split(" ").length <= 4
  );
}

/** The amount, or undefined when the text is anything but a price. */
export function priceOf(s: string): number | undefined {
  const m = PRICE.exec(plainText(s).trim());
  if (!m || !/[^\d.,' -]/.test(s)) return undefined;
  return Number(m[1]!.replace(/\D/g, "")) + (m[2] && m[2] !== "-" ? Number(m[2]) / 100 : 0);
}

/** The same renewal told twice: the same mail and day, or the same sender's for that day under a longer or shorter name. */
function sameThing(a: NewRenewal, b: NewRenewal): boolean {
  // One mail says one renewal: "in 7 days" read as another day is still it. (Next year's may come in the same thread.)
  const near = Math.abs(Date.parse(a.day) - Date.parse(b.day)) < 60 * 86_400_000;
  if (near && a.kind === b.kind && refKey(a.source) === refKey(b.source)) return true;
  if (a.day !== b.day) return false;
  return a.source === b.source || (a.sender === b.sender && (hasWords(a.service, b.service) || hasWords(b.service, a.service)));
}

/** Whole words, whatever their case: "Max" isn't in "Pay Maxwell". */
function hasWords(text: string, words: string): boolean {
  const w = words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

export const cameAt = (m: FoundMail) => Date.parse(m.arrived || m.date);

/** The service is who the mail is from: its words are in the sender's name, or run together in the domain. */
export function namedBy(service: string, from: { address: string; name: string }): boolean {
  const squeezed = service.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const domain = from.address.split("@")[1]!.replace(/[.-]/g, "");
  return hasWords(from.name, service) || (squeezed.length > 3 && domain.includes(squeezed));
}

const ENTITIES: Record<string, string> = { euro: "€", pound: "£", yen: "¥", dollar: "$", nbsp: " ", rsquo: "'", apos: "'", amp: "&" };

/** A mail's text as the patterns below take it: at most 50,000 characters, one space at a time. */
export function plainText(text: string): string {
  return text
    .slice(0, 200_000)
    .replace(/&(?:#(\d{2,6})|([a-z]{3,6}));/g, (all, n: string | undefined, name: string | undefined) =>
      n ? String.fromCodePoint(Math.min(Number(n), 0x10ffff)) : (ENTITIES[name!] ?? all),
    )
    .replace(/[\s\u200b-\u200d\u2060\ufeff]+/g, " ")
    .replace(/[’ʼ]/g, "'")
    .slice(0, 50_000);
}

/** The ways a currency is written. */
const CURRENCIES = [
  ["$", "USD", "[Dd]ollars?"],
  ["€", "EUR", "[Ee]uros?"],
  ["£", "GBP", "[Pp]ounds?"],
  ["¥", "JPY", "CNY"],
  ["₹", "INR", "Rs\\.?"],
  ["₩", "KRW"],
  ["kr", "SEK", "NOK", "DKK"],
  ["zł", "PLN"],
  ["Kč", "CZK"],
];

/** This amount as mails write it, and its currency. */
function written(price: string): { n: string; c: string } | undefined {
  const amount = priceOf(price);
  const currency = /[A-Z]{3}|[$€£¥₹₩]|kr|zł|Kč/.exec(price)?.[0];
  if (amount === undefined || !currency) return undefined;
  const [whole, cents] = amount.toFixed(2).split(".") as [string, string];
  const c = `(?:${(CURRENCIES.find((x) => x.includes(currency)) ?? [currency]).join("|").replace("$", "\\$")})`;
  const thousands = whole.replace(/\B(?=(\d{3})+$)/g, "[.,' ]?");
  return { n: `${thousands}${cents === "00" ? "(?:[.,](?:00|-))?" : `[.,]${cents}`}(?![.,']?\\d)`, c };
}

/** Whether the text (plainText) has this amount, written any usual way, beside this currency. */
export function saysPrice(text: string, price: string): boolean {
  const w = written(price);
  // "CAD $119.00" has both.
  return !!w && new RegExp(`${w.c} ?[$€£¥]?${w.n}|(?<![\\d.,'])${w.n} ?${w.c}`, "u").test(text);
}

/** "from 12,99 to 14,99 €": the old price without a currency, just before the new one. */
export function saysRise(text: string, before: string, price: string): boolean {
  const [a, b] = [written(before), written(price)];
  return !!a && !!b && a.c === b.c && new RegExp(`(?<![\\d.,'])${a.n}[^\\d]{1,20}${b.n} ?${b.c}`, "u").test(text);
}

const LANGUAGES = ["en", "de", "fr", "es", "it", "pt", "nl", "sv", "da", "nb", "fi", "pl", "cs", "tr", "ro", "hu", "el", "uk", "ru"];

/** Whether the text (plainText) says this day: with the month's name, in numbers either way round, or as "in 7 days" from when it came. */
export function saysDay(text: string, day: string, cameAt: number): boolean {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const t = text.toLowerCase();
  const date = new Date(`${day}T12:00:00Z`);
  const months = new Set(
    LANGUAGES.flatMap((l) =>
      (["long", "short"] as const).flatMap((month) => [
        date.toLocaleDateString(l, { month, timeZone: "UTC" }),
        // As it's written in a date ("16 stycznia"), where that differs.
        new Intl.DateTimeFormat(l, { month, day: "numeric", timeZone: "UTC" }).formatToParts(date).find((p) => p.type === "month")?.value ??
          "",
      ]),
    )
      .map((x) => x.toLowerCase().replace(/\.$/, ""))
      .filter((x) => /\p{L}{3}/u.test(x)),
  );
  const num = `(?<!\\d)0?${d}(?!\\d)(?:st|nd|rd|th|er|\\.|º)?`;
  const name = `(?<!\\p{L})(?:${[...months].join("|")})(?!\\p{L})\\.?`;
  // A year beside it is that year: a receipt's "14 January 2026" isn't next January's renewal.
  const named = new RegExp(`(?:${num} ?(?:of|de|di|-|/)? ?${name}|${name},? ?${num})(?:,? ?(?:de )?(20\\d\\d)(?!\\d))?`, "gu");
  if ([...t.matchAll(named)].some((x) => !x[1] || Number(x[1]) === y)) return true;
  const [dd, mm, yy] = [`0?${d}`, `0?${m}`, `(?:${y}|${y % 100})`];
  const numbers = [
    `${y}[-/.]${mm}[-/.]${dd}`,
    `${dd}[-/.] ?${mm}[-/.] ?${yy}`,
    `${mm}[-/.]${dd}[-/.]${yy}`,
    `(?:${dd}/${mm}|${mm}/${dd}|${dd}\\.${mm}\\.)(?![-/.]?\\d)`,
  ];
  if (new RegExp(`(?<![\\d/.$€£-])(?:${numbers.join("|")})(?!\\d)`).test(t)) return true;
  // Counted from when it came, a day either way: that day depends on where one stands.
  const inDays = Math.round(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${new Date(cameAt).toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000,
  );
  const near = [inDays - 1, inDays, inDays + 1].filter((x) => x > 0);
  if (
    near.includes(7) &&
    /(?<!\p{L})(?:(?:in|within) (?:a|one) week|in einer woche|dans une semaine|en una semana|tra una settimana)(?!\p{L})/u.test(t)
  )
    return true;
  return (
    near.length > 0 && new RegExp(`(?<!\\d)(?:${near.join("|")})[ -](?:days?|tagen?|jours?|d[ií]as?|giorni|dagen)(?!\\p{L})`, "u").test(t)
  );
}
