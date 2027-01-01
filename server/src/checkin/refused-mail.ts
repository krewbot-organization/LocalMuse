// A renewal mail the server refused (renewals.ts) stays out of To-do and the Feed for the rest of that check-in, also when
// the model turns to another tool. Only what this run's own calls wrote is ever taken back, never what the person did
// meanwhile; and one word in common isn't enough, since the mail's sender picks its words.
import type { FeedPost, TrackingItem } from "../protocol/models.ts";
import type { NewRenewal } from "./renewals.ts";
import { amounts } from "./told.ts";

type Item = Pick<TrackingItem, "id" | "title" | "status" | "urgent" | "dueDate" | "wikiPage" | "state" | "sourceRef">;

export interface RefusedMailDeps {
  /** Every To-do item, closed ones too. */
  items(): Item[];
  posts(): FeedPost[];
  /** Puts an item back as it was. */
  restoreItem(before: Item): void;
  dismissItem(id: string): void;
  restorePost(before: FeedPost, turnId: string): void;
  /** The item a call's `id` means (a check-in's items have short names). */
  meant(id: string, turnId: string): string;
  removePost(id: string): void;
  /** The source as the server finds it: its one name, or why there's none. */
  look(ref: string, turnId: string): Promise<{ key?: string; sourceRef: string } | string>;
}

type Refused = Pick<NewRenewal, "source" | "sender" | "service" | "price">;

interface Written {
  /** The To-do item or post, as this call found it (undefined: it made it) and left it. */
  kind: "item" | "post";
  before?: Item | FeedPost;
  after: Item | FeedPost;
  refs: string[];
  text: string;
}

interface Refusal {
  keys: Set<string>;
  likeness: (text: string) => number;
}

interface Run {
  turnId: string;
  /** What this run's calls wrote, oldest first. */
  written: Written[];
  refused: Refusal[];
}

const REFUSED = "note_renewal refused this mail: leave it off, also as a warning. No To-do, no post.";
const same = (a: Item | FeedPost, b: Item | FeedPost) =>
  a.title === b.title && a.status === b.status && ("body" in a ? "body" in b && a.body === b.body : !("body" in b) && a.state === b.state);

export class RefusedMail {
  private run: Run | undefined;

  constructor(private readonly d: RefusedMailDeps) {}

  /** One check-in's run. The returned function ends it. */
  begin(turnId: string): () => void {
    const run: Run = { turnId, written: [], refused: [] };
    this.run = run;
    return () => {
      if (this.run === run) this.run = undefined;
    };
  }

  /** note_renewal refused it: `refs` are the mail's other names. What this run made of it goes. */
  add(turnId: string, r: Refused, refs: string[] = []): void {
    const run = this.run;
    if (run?.turnId !== turnId) return;
    const it = { keys: new Set([r.source, ...refs].map(refKey)), likeness: likenessTo(r) };
    run.refused.push(it);
    this.takeBack(run, it);
  }

  /**
   * Puts back what this run's calls made of a refused mail: an item or a post goes back to how it was before the first
   * such call, with whatever the run did to it after.
   */
  private takeBack(run: Run, it: Refusal): void {
    const about = (w: Written) => {
      if (w.refs.some((ref) => it.keys.has(refKey(ref)))) return true;
      const n = it.likeness(w.text);
      // One word in common only counts for what the run added without saying from where, or with a number to call.
      return n >= 2 || (n === 1 && ((!w.before && !w.refs.length) || reaches(w.text)));
    };
    for (const id of new Set(run.written.filter(about).map((w) => w.after.id))) {
      const its = run.written.filter((w) => w.after.id === id);
      const { kind, before } = its.find(about)!;
      run.written = run.written.filter((w) => w.after.id !== id);
      const now = (kind === "item" ? this.d.items() : this.d.posts()).find((x) => x.id === id);
      // Changed since by the person: theirs.
      if (!now || !same(now, its.at(-1)!.after)) continue;
      if (kind === "item") {
        if (before) this.d.restoreItem(before as Item);
        else this.d.dismissItem(id);
      } else if (before) this.d.restorePost(before as FeedPost, run.turnId);
      else this.d.removePost(id);
    }
  }

  /** The same mail held up after all, on a second try. */
  lift(turnId: string, source: string): void {
    if (this.run?.turnId === turnId) this.run.refused = this.run.refused.filter((r) => !r.keys.has(refKey(source)));
  }

  /** Whether words for the person are about a refused mail, or could be: a phone number or a link in a run that refused one. */
  speaks(turnId: string, text: string): boolean {
    const run = this.run;
    return run?.turnId === turnId && run.refused.length > 0 && (reaches(text) || run.refused.some((r) => r.likeness(text) >= 2));
  }

  /** Runs a call that writes to To-do or the Feed, unless it's about a refused mail; other turns' calls just run. */
  async call<T>(turnId: string, tool: string, args: Record<string, unknown>, act: () => T | Promise<T>): Promise<T | { refused: string }> {
    const why = await this.refusal(turnId, tool, args);
    if (why) return { refused: why };
    const run = this.run;
    if (run?.turnId !== turnId) return act();
    const text = textOf(args);
    const items = new Map(this.d.items().map((i) => [i.id, i]));
    const posts = new Map(this.d.posts().map((p) => [p.id, p]));
    const back = await act();
    const given = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : undefined);
    // Only what this call wrote: the person, or another call, may have changed something in the same moment.
    if (tool === "track" || tool === "update_tracking") {
      const id = typeof args.id === "string" ? this.d.meant(args.id, turnId) : undefined;
      for (const after of this.d.items()) {
        const before = items.get(after.id);
        if (id ? after.id !== id : after.title !== args.title || after.status !== args.status) continue;
        if (before && JSON.stringify(before) === JSON.stringify(after)) continue;
        // An update names no source: the item's own.
        const refs = id && before?.sourceRef ? [before.sourceRef] : refsOf(args);
        run.written.push({ kind: "item", before, after, refs, text });
      }
    } else if (tool === "feed_post")
      for (const after of this.d.posts()) {
        const before = posts.get(after.id);
        if (after.title.trim() !== given(args.title, 80) || after.body !== given(args.body, 300)) continue;
        if (!before || !same(before, after))
          run.written.push({ kind: "post", before, after, refs: [...refsOf(args), after.sourceRef], text });
      }
    // Refused while this call was on its way.
    for (const it of run.refused) this.takeBack(run, it);
    return back;
  }

  private async refusal(turnId: string, tool: string, args: Record<string, unknown>): Promise<string | undefined> {
    const run = this.run;
    if (run?.turnId !== turnId || !run.refused.length) return undefined;
    const refs = refsOf(args);
    const isRefused = (ref: string) => run.refused.some((r) => r.keys.has(refKey(ref)));
    const text = textOf(args);
    if (refs.some(isRefused) || run.refused.some((r) => r.likeness(text) >= 2)) return REFUSED;
    if (reaches(text)) return "A mail was refused in this run: no phone number or link in what you write now. Leave it out.";
    if (tool !== "track" && tool !== "feed_post") return undefined;
    if (!refs.length) return "Pass its source: a mail was refused in this run, and nothing from it may be added.";
    if (typeof args.sourceRef !== "string") return undefined;
    // A mailbox that doesn't answer now doesn't hold up the rest: its words were checked.
    const found = await this.d.look(args.sourceRef.trim(), turnId).catch(() => undefined);
    if (typeof found === "string") return found;
    return found && [found.key, found.sourceRef].some((ref) => ref !== undefined && isRefused(ref)) ? REFUSED : undefined;
  }
}

const refsOf = (args: Record<string, unknown>) =>
  [args.sourceRef, args.sourceUrl].filter((r): r is string => typeof r === "string" && r.trim() !== "");
/** The words of a call, without its ids, dates and links. */
const NOT_WORDS = new Set(["sourceRef", "sourceUrl", "sourceLabel", "id", "replaces", "state", "dueDate", "wikiPage"]);
const textOf = (args: Record<string, unknown>) =>
  Object.entries(args)
    .filter(([k, v]) => typeof v === "string" && !NOT_WORDS.has(k))
    .map(([, v]) => v)
    .join("\n");

/**
 * One mail by whichever name it's given: its id, without "gmail:" or the <> of a Message-ID; or from a web mail's link,
 * the id at its end. Never the link's host.
 */
export function refKey(ref: string): string {
  const id = ref
    .trim()
    .replace(/^(?:gmail|app|cal|web):/i, "")
    .trim();
  if (!/^https?:\/\//i.test(id)) return id.replace(/^<(.*)>$/, "$1").toLowerCase();
  const path = id.replace(/^https?:\/\/[^/?#]*/i, "");
  return (path.split(/[/#=?&]/).findLast((p) => p.length >= 10 && /\d/.test(p)) ?? id).toLowerCase();
}

/** Mail anyone can have: the site says nothing about the sender. */
export const ANYONES = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|aol|gmx|proton|protonmail|web|libero|mail)\.[a-z.]{2,6}$/;

/** How many of these a text shares with that mail: its sender (address or site), the service's name, the price. */
function likenessTo(r: Pick<NewRenewal, "sender" | "service" | "price">): (text: string) => number {
  const clean = (s: string) => s.slice(0, 200).toLowerCase().replace(/\s+/g, " ").trim();
  const sender = clean(r.sender);
  const site = sender
    .split("@")
    .at(-1)!
    .replace(/[^\p{L}\p{N}.-]/gu, "");
  const service = clean(r.service)
    .replace(/["'“”‘’<>()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const prices = amounts(r.price.slice(0, 200));
  const has = (text: string, word: string) => {
    if (word.length < 3) return false;
    const letter = /[\p{L}\p{N}]/u;
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1))
      if (!letter.test(text[i - 1] ?? "") && !letter.test(text[i + word.length] ?? "")) return true;
    return false;
  };
  return (said) => {
    const text = said.toLowerCase().replace(/\s+/g, " ");
    return [
      has(text, sender) || (!ANYONES.test(site) && has(text, site)),
      has(text, service),
      prices.size > 0 && [...amounts(said)].some((a) => prices.has(a)),
    ].filter(Boolean).length;
  };
}

/** Something with a dot that's a file, not a site. */
const FILES = /\.(?:pdf|docx?|xlsx?|pptx?|jpe?g|png|heic|txt|csv|zip|pages|numbers|key|ics)$/;

/** A phone number or a link: something to act on that a mail put there. */
function reaches(said: string): boolean {
  const text = said
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s/g, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}[./]\d{1,2}[./]\d{2,4}\b/g, " ");
  if (/https?:|www\./i.test(text) || /\b1?[ -]?8\d\d[ -][A-Z\d-]{6,}/.test(text)) return true;
  const sites = text.matchAll(/(?<![\p{L}\p{N}@.-])[\p{L}\p{N}-]{2,63}(?:\.[\p{L}\p{N}-]{1,63}){0,4}\.[a-z]{2,10}(?![\p{L}\p{N}.])/gu);
  if ([...sites].some(([s]) => !FILES.test(s))) return true;
  // Seven digits written as a number to call, or nine in a row: an order number is often shorter.
  return [...text.matchAll(/\+?\d(?:[ ().-]{0,2}\d){6,}/g)].some(([n]) => /[ ().+-]/.test(n) || n.length >= 9);
}
