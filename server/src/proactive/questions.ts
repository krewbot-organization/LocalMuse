// Questions the server itself has for the person, in its own words and without a model: "Marco said you'd have the quote by
// Wednesday. Should I ask?" They're unasked messages like a look's and go by the same rules (unasked.ts). A yes is the go
// to prepare the step; sending it still asks.
import { logger } from "../core/log.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import { QUESTION, type Unasked } from "./unasked.ts";

const log = logger("questions");

export interface Question {
  /** What it's about (todo:<id>, promise:<id>:<day>): each is asked about once. */
  sources: string[];
  /** Where it's from (a mail's reference): no look brings that up again. */
  also?: string[];
  /** The whole message, plain words. */
  text: string;
  /** For the chat's agent: what a yes means. */
  prepared: string;
  /** Not worth asking after this. */
  until: number;
  /** Looks again whether it's still true, right before it's sent: the question as it stands then, or none. */
  check?(): Promise<Question | undefined>;
  /** It was sent. */
  asked?(): void;
}

export interface QuestionDeps {
  unasked: Pick<Unasked, "refusal" | "ask" | "nextAt" | "used">;
  enabled(): boolean;
  perDay(): number;
  /** A turn or a look is going. */
  busy(): boolean;
  chats: Pick<ChatStore, "mainChatId">;
  alert(chatId: string, messageId: string, body: string): void;
  now(): number;
}

const MAX_TEXT = 500;
/** After a check that says no, or can't tell. */
const AGAIN_MS = 2 * 3_600_000;

export class Questions {
  private checking = false;
  /** By its sources: not before then. */
  private readonly later = new Map<string, number>();

  constructor(
    private readonly d: QuestionDeps,
    /** What there is to ask right now, the most pressing first; asked again before each message. */
    private readonly asks: Array<() => Question[]>,
  ) {}

  private all(): Question[] {
    return this.d.enabled() ? this.asks.flatMap((ask) => ask()).filter((q) => this.fits(q)) : [];
  }

  private fits(q: Question): boolean {
    return q.until > this.d.now() && q.sources.length > 0 && q.text.length <= MAX_TEXT && !q.sources.some((s) => this.d.unasked.used(s));
  }

  /** When there's one to send (WakeClock); undefined: none, or not today. */
  nextAt(): number | undefined {
    const at = this.d.unasked.nextAt(this.d.perDay());
    if (at === undefined) return undefined;
    const times = this.all().flatMap((q) => {
      const from = Math.max(at, this.later.get(keyOf(q)) ?? 0);
      return from < q.until ? [from] : [];
    });
    return times.length ? Math.min(...times) : undefined;
  }

  /** Sends one, if there is one and it may go now. */
  async tick(): Promise<boolean> {
    if (this.checking || this.d.busy()) return false;
    this.checking = true;
    try {
      for (const q of this.all()) {
        if ((this.later.get(keyOf(q)) ?? 0) > this.d.now() || this.refused(q)) continue;
        const now = q.check ? await q.check().catch(() => undefined) : q;
        // Meanwhile a turn or a look may have begun: then at a later tick.
        if (now && this.d.busy()) return false;
        // Or the person has turned it off, or invited a guest.
        if (now && this.stands(now) && !this.refused(now)) return this.send(now);
        this.later.set(keyOf(q), this.d.now() + AGAIN_MS);
      }
      return false;
    } catch (err) {
      log.warn("couldn't ask", { error: err instanceof Error ? err.name : "failed" });
      return false;
    } finally {
      this.checking = false;
    }
  }

  /** All it's about is still there to ask. */
  private stands(q: Question): boolean {
    const open = new Set(this.all().flatMap((x) => x.sources));
    return this.fits(q) && q.sources.every((s) => open.has(s));
  }

  private message(q: Question) {
    return { source: q.sources[0]!, passId: `${QUESTION}${this.d.now()}`, text: q.text, prepared: q.prepared };
  }

  private refused(q: Question): boolean {
    return !!this.d.unasked.refusal(this.message(q), this.d.perDay());
  }

  private send(q: Question): boolean {
    const { id } = this.d.unasked.ask(this.message(q), [...q.sources.slice(1), ...(q.also ?? [])], q.asked);
    this.d.alert(this.d.chats.mainChatId(), id, q.text);
    return true;
  }
}

const keyOf = (q: Question) => q.sources.join(" ");
