// Questions the server itself has for the person, in its own words and without a model: "Marco promised you the quote by
// Wednesday. Should I ask?" They're unasked messages like a look's and go by the same rules (unasked.ts). A yes is the go
// to prepare the step; sending it still asks.
import type { ChatStore } from "../chats/chat-store.ts";
import { QUESTION, type Unasked } from "./unasked.ts";

export interface Question {
  /** What it's about (todo:<id>, promise:<id>): each is asked about once. */
  sources: string[];
  /** Where it's from (a mail's reference): no look brings that up again. */
  also?: string[];
  /** The whole message, plain words. */
  text: string;
  /** For the chat's agent: what a yes means. */
  prepared: string;
  /** Not worth asking after this. */
  until: number;
  /** It was sent. */
  asked?(): void;
}

export interface QuestionDeps {
  unasked: Pick<Unasked, "refusal" | "put" | "nextAt" | "briefSaid" | "used">;
  enabled(): boolean;
  perDay(): number;
  /** A turn or a run is going. */
  busy(): boolean;
  chats: Pick<ChatStore, "mainChatId">;
  alert(chatId: string, messageId: string, body: string): void;
  now(): number;
}

const MAX_TEXT = 500;

export class Questions {
  constructor(
    private readonly d: QuestionDeps,
    /** What there is to ask right now, the most pressing first; asked again before each message. */
    private readonly asks: Array<() => Question[]>,
  ) {}

  /** The next one that may go at all. */
  private next(): Question | undefined {
    if (!this.d.enabled()) return undefined;
    for (const ask of this.asks)
      for (const q of ask())
        if (q.until > this.d.now() && q.sources.length && q.text.length <= MAX_TEXT && !q.sources.some((s) => this.d.unasked.used(s)))
          return q;
    return undefined;
  }

  /** When there's one to send (WakeClock); undefined: none, or not today. */
  nextAt(): number | undefined {
    const q = this.next();
    const at = q && this.d.unasked.nextAt(this.d.perDay());
    return at !== undefined && at < q!.until ? at : undefined;
  }

  /** Sends one, if there is one and it may go now. */
  tick(): boolean {
    if (this.d.busy()) return false;
    const q = this.next();
    if (!q) return false;
    const [source, ...others] = q.sources;
    const m = { source: source!, passId: `${QUESTION}${this.d.now()}`, text: q.text, prepared: q.prepared };
    if (this.d.unasked.refusal(m, this.d.perDay())) return false;
    const { id } = this.d.unasked.put(m);
    this.d.unasked.briefSaid(id, "", [...others, ...(q.also ?? [])]);
    q.asked?.();
    this.d.alert(this.d.chats.mainChatId(), id, q.text);
    return true;
  }
}
