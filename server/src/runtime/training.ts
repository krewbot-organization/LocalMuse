// "Ask once there" (decided 2027-01-01): a model's provider may train on what it gets, and a person's mail, calendar, Drive files
// and texts hold what others wrote. So the owner is asked with a card, once for each such provider; only a yes sends them there.
// Kept in settings.json (training), by provider and by what the answer covers. What's in a chat, To-do or memory already isn't
// covered: only what's read from now on.
import { actOnCard, type CardPart, completeCard, findCard } from "../chats/cards.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { Message, TrainingState } from "../protocol/models.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { ProviderId } from "./providers.ts";

/** What an answer can cover. */
export type Covered = NonNullable<CardPart["training"]>["covers"][number];
/** What's read for the person, in the order it's named. Texts are PromiseTexts' own: only what's looked through for promises. */
export const READ = ["mail", "calendar", "drive"] as const;
export type Read = (typeof READ)[number];
/** The models that could get it: the chats', the fast one background runs use, or either. */
export type Run = "chat" | "fast" | "background";

const CARD = "training";
/** When the question nobody has answered was last put. */
const ASKED = "training.askedAt";
/** Since when one of the owner's apps has known the card: before that, nothing but texts is held back (nobody would see why). */
const KNOWN = "training.knownAt";
/** The card a chat waits for: it carries on after a yes. */
const WAITING = "training.waiting";
/** The card the check-in has mentioned. */
const SAID = "training.said";
/** Gone unanswered (another model, a guest), it comes back at most this often. */
const AGAIN_MS = 7 * 86_400_000;

const FREE = "You're using a free model. Its provider may use what it gets to train its models.";
const GEMINI =
  "You're using Google Gemini with your own key. If the key is on Google's free tier, Google may use what it gets to improve its products, and people there may read it.";
const TEXTS =
  "That would include your texts that name a day or time and a few around them, new texts in chats with an open promise, and what other people wrote.";
const NAMES: Record<Read, string> = { mail: "mail", calendar: "calendar events", drive: "Drive files" };
const YOURS: Record<Read, string> = { mail: "your mail", calendar: "your calendar", drive: "your Drive files" };

/** A refused read, for the agent. */
const notRead = (say: string) => `Not read. Tell the user: "${say}" Don't look for another way to it.`;
const listed = (words: string[]) => (words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
const inOrder = (what: Iterable<Covered>): Covered[] => {
  const set = new Set(what);
  return [...READ, "texts" as const].filter((w) => set.has(w));
};
const isRead = (w: Covered): w is Read => w !== "texts";

function words(provider: string, covers: Covered[]): { title: string; text: string } {
  const read = covers.filter(isRead);
  return {
    title: read[0] ? `Read ${YOURS[read[0]]} with this model?` : "Find promises in your texts?",
    text: [
      provider === "google" ? GEMINI : FREE,
      ...(read.length
        ? [`That would include the ${listed(read.map((w) => NAMES[w]))} I read for you, and what other people wrote in them.`]
        : []),
      ...(covers.includes("texts") ? [TEXTS] : []),
    ].join(" "),
  };
}

export interface TrainingDeps {
  db: Db;
  chats: ChatStore;
  file: Pick<SettingsFile, "value" | "update">;
  /** The provider of these models, unless none of them trains on what it gets. `known` false: nobody could say. */
  provider(run: Run): { id: ProviderId; known: boolean } | undefined;
  /** What's connected that could be read. */
  connected(): Read[];
  /** What a provider's list says about its models is there (OpenRouter's). Never throws. */
  prepare(): Promise<void>;
  /** A chat that waited goes on with what it was asked. */
  goOn(chatId: string, text: string): void;
  now(): number;
}

export class Training {
  /** Texts are to be looked through (PromiseTexts says so, at each look). */
  private texts = false;

  constructor(private readonly d: TrainingDeps) {}

  private answered(provider: string, what: Covered): boolean | undefined {
    return this.d.file.value.training?.[provider]?.[what];
  }

  // ---- Texts ----

  /** The model in use may have the texts: its provider doesn't train on them, or the owner said yes. */
  allowed(what: "texts"): boolean {
    const provider = this.d.provider("fast");
    return !provider || this.answered(provider.id, what) === true;
  }

  /** The question about texts, or none any more. */
  ask(_: "texts", needed: boolean): void {
    this.texts = needed;
    this.update();
  }

  // ---- Mail, calendars, Drive ----

  /** One of the owner's apps knows the card, and has the switch to change the answer. */
  known(): void {
    if (this.holds()) return;
    kvSet(this.d.db, KNOWN, String(this.d.now()));
    void this.check();
  }

  private holds(): boolean {
    return !!kvGet(this.d.db, KNOWN);
  }

  /** Which of these don't go to the models now. One nobody can say anything about (no list) counts as before: not held. */
  held(what: readonly Read[], run: Run): Read[] {
    const provider = this.holds() ? this.d.provider(run) : undefined;
    return provider?.known ? what.filter((w) => this.answered(provider.id, w) !== true) : [];
  }

  /** As `held`, once the provider's list of models was there to look in. */
  async heldNow(what: readonly Read[], run: Run): Promise<Read[]> {
    if (!this.holds()) return [];
    await this.d.prepare();
    return this.held(what, run);
  }

  /**
   * Before something of these is read for a model: why not, in the words for the person, or undefined when it may be. The question
   * is put where it's needed: in the chat that wants it (`chatId`, a turn the owner started, which carries on after a yes), else in
   * the main chat. A background run brings a question back only as often as `update` does.
   */
  async refuse(what: readonly Read[], at: { run: Run; chatId?: string }): Promise<string | undefined> {
    const held = await this.heldNow(what, at.run);
    const first = held[0];
    if (!first) return undefined;
    const provider = this.d.provider(at.run)!.id;
    const open = held.find((w) => this.answered(provider, w) === undefined);
    if (!open)
      return notRead(
        `You've chosen not to have ${YOURS[first]} read with this model, because its provider may train on what it gets. To have me read it, choose another model in Settings, or allow it there under Connections.`,
      );
    this.update({ also: held, asked: at.run !== "background", ...(at.chatId ? { chatId: at.chatId } : {}) });
    return notRead(`I can't read ${YOURS[open]} with this model until you've answered the card: its provider may train on what it gets.`);
  }

  /** The question goes, comes or changes with the model and with what's connected. */
  async check(): Promise<void> {
    await this.d.prepare();
    this.update();
  }

  /** What the check-in says, once for each question: what it leaves out until there's an answer. */
  waitingText(): string | undefined {
    const card = this.d.chats.openCards(CARD).at(-1);
    const read = card?.card.training?.covers.filter(isRead) ?? [];
    if (!card || !read.length || kvGet(this.d.db, SAID) === card.message.id) return undefined;
    kvSet(this.d.db, SAID, card.message.id);
    return `Until you've answered the card about this model, I'm leaving ${listed(read.map((w) => YOURS[w]))} out of my check-ins.`;
  }

  // ---- The card ----

  /** What there's to ask about now: what's connected or wanted, has no answer yet, and would go to a provider that may train on it. */
  private open(also: readonly Read[]): { provider: ProviderId; covers: Covered[] } | undefined {
    const background = this.holds() ? this.d.provider("background") : undefined;
    const fast = this.texts ? this.d.provider("fast") : undefined;
    const provider = background?.known ? background.id : fast?.known ? fast.id : undefined;
    if (!provider) return undefined;
    const covers = inOrder([
      ...(background?.known ? [...this.d.connected(), ...also] : []),
      ...(fast?.known ? ["texts" as const] : []),
    ]).filter((w) => this.answered(provider, w) === undefined);
    return covers.length ? { provider, covers } : undefined;
  }

  /**
   * One card at most, for the provider in use: one that asks too little is replaced, one that's over goes. `asked`: somebody wants it
   * now, so how long ago it was last put doesn't matter; `chatId`: there, as something new after what they wrote.
   */
  private update(want: { also?: readonly Read[]; asked?: boolean; chatId?: string } = {}): void {
    const provider = this.d.provider("background") ?? this.d.provider("fast");
    // Nobody can say what it does: an open question stays as it is.
    if (provider && !provider.known) return;
    const main = this.d.chats.mainChatId();
    const open = this.open(want.also ?? []);
    let there = false;
    let replaced = false;
    for (const found of this.d.chats.openCards(CARD)) {
      const t = found.card.training;
      const fits = open && t?.provider === open.provider;
      const place = !want.chatId || (found.message.chatId === want.chatId && !this.d.chats.wroteAfter(want.chatId, found.message.id));
      if (fits && !there && place && open.covers.every((w) => t!.covers.includes(w))) {
        there = true;
        if (want.chatId) this.waits(found.message);
      } else {
        if (fits) replaced = true;
        completeCard(this.d.chats, found, (c) => void (c.skipped = true));
      }
    }
    if (!open || there) return;
    // A time ahead of now is from a clock that was wrong.
    const since = this.d.now() - Number(kvGet(this.d.db, ASKED) ?? 0);
    if (!replaced && !want.asked && since >= 0 && since < AGAIN_MS) return;
    kvSet(this.d.db, ASKED, String(this.d.now()));
    const m = this.d.chats.addMessage(want.chatId ?? main, "system", [
      { type: "card", card: CARD, training: { ...open, ...words(open.provider, open.covers) } },
    ]);
    if (want.chatId) this.waits(m);
  }

  private waits(card: Message): void {
    kvSet(this.d.db, WAITING, card.id);
  }

  answer(messageId: string, allow: boolean): Promise<Message> {
    const found = findCard(this.d.chats, messageId, CARD, { open: true });
    return actOnCard(found, async () => {
      const { provider, covers } = found.card.training!;
      await this.save(provider, covers, allow);
      const done = completeCard(this.d.chats, found, (c) => void (allow || (c.declined = true)));
      const read = covers.filter(isRead);
      if (allow && read.length && kvGet(this.d.db, WAITING) === messageId)
        this.d.goOn(
          found.message.chatId,
          `The user allowed it: you may read ${listed(read.map((w) => YOURS[w].replace("your", "their")))} with this model. Carry on with what they asked.`,
        );
      return done;
    });
  }

  private async save(provider: string, covers: readonly Covered[], allow: boolean): Promise<void> {
    const answers = Object.fromEntries(covers.map((what) => [what, allow]));
    await this.d.file.update((d) => void (d.training = { ...d.training, [provider]: { ...d.training?.[provider], ...answers } }));
    kvSet(this.d.db, ASKED, "0");
  }

  /** For the switch in the app: the provider in use, if it may train, and what may go there. Without one there's nothing to switch. */
  state(): TrainingState {
    const provider = this.d.provider("background");
    if (!provider?.known) return {};
    const covers = inOrder([...this.d.connected(), ...READ.filter((w) => this.answered(provider.id, w) !== undefined)]).filter(isRead);
    if (!covers.length) return {};
    return {
      provider: provider.id,
      covers,
      title: `Let this model read ${listed(covers.map((w) => YOURS[w]))}`,
      allowed: covers.every((w) => this.answered(provider.id, w) === true),
      text: words(provider.id, covers).text,
    };
  }

  /** The switch: one answer for all it names. */
  async set(allow: boolean): Promise<TrainingState> {
    const { provider, covers } = this.state();
    if (provider && covers) {
      await this.save(provider, covers, allow);
      this.update();
    }
    return this.state();
  }

  /** Texts turned on again by hand: a "Keep off" is asked about again. */
  async askAgain(what: "texts"): Promise<void> {
    kvSet(this.d.db, ASKED, "0");
    if (!Object.values(this.d.file.value.training ?? {}).some((a) => a[what] === false)) return;
    await this.d.file.update((d) => {
      for (const answers of Object.values(d.training ?? {})) if (answers[what] === false) delete answers[what];
    });
  }
}
