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
/**
 * What's read for the person, in the order it's named. `messages`: texts they ask about in a chat; `texts` are PromiseTexts' own, what's
 * looked through for promises. Apart, so that a yes to the one never counts for the other.
 */
export const READ = ["mail", "calendar", "messages", "drive"] as const;
export type Read = (typeof READ)[number];
/** What a check-in reads. */
export const CHECK_IN_READS = ["mail", "calendar", "drive"] as const satisfies readonly Read[];
/** The models that could get it: the chats', the fast one background runs use, either, or any in use (voice calls' too). */
export type Run = "chat" | "fast" | "background" | "any";
/** Who wants to read: what kind of run, which one (it may still be on the model it started with), and where to ask. */
export interface Reader {
  run: Run;
  /** As it told `uses` in app.ts. */
  key?: string;
  /** The owner's own chat that wants it: asked there, now, and it carries on after a yes. */
  chatId?: string;
  /** Somebody else on the assistant, who can't answer. */
  guest?: boolean;
}
type Provider = { id: ProviderId; known: boolean } | undefined;

const CARD = "training";
/** When the question nobody has answered was last put. */
const ASKED = "training.askedAt";
/** Since when one of the owner's apps has known the card: before that, nothing but texts is held back (nobody would see why). */
const KNOWN = "training.knownAt";
/** The card a chat waits for: it carries on after a yes. */
const WAITING = "training.waiting";
/** The questions the check-in has mentioned, until they're answered. */
const SAID = "training.said";
/** Gone unanswered (another model, a guest), it comes back at most this often. */
const AGAIN_MS = 7 * 86_400_000;

const FREE = "You're using a free model. Its provider may use what it gets to train its models.";
const GEMINI =
  "You're using Google Gemini with your own key. If the key is on Google's free tier, Google may use what it gets to improve its products, and people there may read it.";
const TEXTS =
  "That would include your texts that name a day or time and a few around them, new texts in chats with an open promise, and what other people wrote.";
const NAMES: Record<Read, string> = { mail: "mail", calendar: "calendar events", messages: "text messages", drive: "Drive files" };
const YOURS: Record<Read, string> = {
  mail: "your mail",
  calendar: "your calendar",
  messages: "your text messages",
  drive: "your Drive files",
};

/** To a guest: the owner's. Texts can be from the guest's own Mac. */
const THEIRS = (w: Read) => (w === "messages" ? "text messages" : YOURS[w].replace("your", "the owner's"));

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
  provider(run: Run): Provider;
  /** The same for the model this run started with: a switch since doesn't reach it. */
  started(key: string): Provider;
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
  private texts: boolean | undefined;
  private stopped = false;

  constructor(private readonly d: TrainingDeps) {}

  private answered(provider: string, what: Covered): boolean | undefined {
    return this.d.file.value.training?.[provider]?.[what];
  }

  // ---- Texts ----

  /** The model in use may have the texts: its provider doesn't train on them, or the owner said yes. */
  allowed(what: "texts"): boolean {
    const provider = this.d.provider("fast");
    // "Keep off" for texts read in a chat keeps these off too.
    return !provider || (this.answered(provider.id, what) === true && this.answered(provider.id, "messages") !== false);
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

  /** Which of these (only what's connected) don't go to this provider. One nobody can say anything about (no list) counts as before. */
  private heldBy(provider: Provider, what: readonly Read[]): Read[] {
    if (!provider?.known || !this.holds()) return [];
    const connected = this.d.connected();
    return what.filter((w) => connected.includes(w) && this.answered(provider.id, w) !== true);
  }

  /** Which of these don't go to the models now. */
  held(what: readonly Read[], run: Run): Read[] {
    return this.heldBy(this.d.provider(run), what);
  }

  /** As `held`, once the provider's list of models was there to look in; `key`: nor to the model this run started with. */
  async heldNow(what: readonly Read[], run: Run, key?: string): Promise<Read[]> {
    if (!this.holds()) return [];
    await this.d.prepare();
    const now = this.held(what, run);
    return now.length || key === undefined ? now : this.heldBy(this.d.started(key), what);
  }

  /**
   * Before something of these is read for a model: why not, for the agent, or undefined when it may be. The question is put in the
   * chat that wants it, else in the main chat; there it comes back only as often as `update` lets it.
   */
  async refuse(what: readonly Read[], by: Reader): Promise<string | undefined> {
    if (!this.holds()) return undefined;
    await this.d.prepare();
    let provider = this.d.provider(by.run);
    let held = this.heldBy(provider, what);
    if (!held.length) {
      provider = by.key === undefined ? undefined : this.d.started(by.key);
      held = this.heldBy(provider, what);
      // A question about a model nobody uses any more wouldn't make sense.
      if (held.length && this.d.provider("any")?.id !== provider!.id)
        return notRead("The model was changed while I was working on this, so I haven't read anything. Please ask me again.");
    }
    if (!held.length) return undefined;
    const open = held.find((w) => this.answered(provider!.id, w) === undefined);
    if (!open)
      return notRead(
        by.guest
          ? `The owner has chosen not to have ${THEIRS(held[0]!)} read with this model, because its provider may train on what it gets. They can choose another model in Settings, or allow it there under Connections.`
          : `You've chosen not to have ${YOURS[held[0]!]} read with this model, because its provider may train on what it gets. To have me read it, choose another model in Settings, or allow it there under Connections.`,
      );
    this.update(by.chatId);
    if (!this.d.chats.openCards(CARD).length)
      return notRead(
        `I can't read ${by.guest ? THEIRS(open) : YOURS[open]} with this model, because its provider may train on what it gets. ${by.guest ? "The owner can allow it" : "Ask me for it in a chat and I'll bring the question back, or allow it"} in Settings under Connections.`,
      );
    return notRead(
      `I can't read ${by.guest ? THEIRS(open) : YOURS[open]} with this model until ${by.guest ? "the owner has" : "you've"} answered the card: its provider may train on what it gets.`,
    );
  }

  /** The question goes, comes or changes with the model and with what's connected. */
  async check(): Promise<void> {
    await this.d.prepare();
    // The server stopped meanwhile: the database is closed.
    if (!this.stopped) this.update();
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * What the check-in says it leaves out until there's an answer: when something is left out that it hasn't named since the last
   * answer (`alert`: a notification too), and once more when the card has gone.
   */
  waiting(): { text: string; alert: boolean } | undefined {
    const open = this.open();
    const held: Read[] = this.held(CHECK_IN_READS, "background");
    const read = open?.covers.filter(isRead).filter((w) => held.includes(w)) ?? [];
    if (!open || !read.length) return undefined;
    const card = this.d.chats.openCards(CARD).length > 0;
    const said = (kvGet(this.d.db, SAID) ?? "").split(" ").filter(Boolean);
    const alert = read.some((w) => !said.includes(`${open.provider}:${w}`));
    const gone = `${open.provider}:gone`;
    if (!alert && (card || said.includes(gone))) return undefined;
    kvSet(this.d.db, SAID, [...new Set([...said, ...read.map((w) => `${open.provider}:${w}`), ...(card ? [] : [gone])])].join(" "));
    const out = listed(read.map((w) => YOURS[w]));
    return {
      alert,
      text: card
        ? `Until you've answered the card about this model, I'm leaving ${out} out of my check-ins.`
        : `I'm leaving ${out} out of my check-ins, because this model's provider may train on what it gets. To change that, ask me for something in there and I'll bring the question back, or allow it in Settings under Connections.`,
    };
  }

  // ---- The card ----

  /** What there's to ask about now: what's connected or wanted, has no answer yet, and would go to a provider that may train on it. */
  private open(): { provider: ProviderId; covers: Covered[] } | undefined {
    const any = this.holds() ? this.d.provider("any") : undefined;
    const fast = this.texts ? this.d.provider("fast") : undefined;
    const provider = any?.known ? any.id : fast?.known ? fast.id : undefined;
    if (!provider) return undefined;
    const covers = inOrder([...(any?.known ? this.d.connected() : []), ...(fast?.known ? ["texts" as const] : [])]).filter(
      (w) => this.answered(provider, w) === undefined && !(w === "texts" && this.answered(provider, "messages") === false),
    );
    return covers.length ? { provider, covers } : undefined;
  }

  /**
   * One card at most, for the provider in use: one that asks too little is replaced, one that's over goes. `chatId`: the owner wants
   * it there now, so how long ago it was last put doesn't matter, and it comes after what they wrote.
   */
  private update(chatId?: string): void {
    const provider = this.d.provider("any");
    // Nobody can say what it does: an open question stays as it is.
    if (provider && !provider.known) return;
    const open = this.open();
    let there = false;
    let replaced = false;
    for (const found of this.d.chats.openCards(CARD)) {
      const t = found.card.training;
      const away = this.d.chats.get(found.message.chatId).archived;
      // One that asks about something answered since (the switch) isn't left: its Allow would undo that.
      const unanswered = !!t && t.covers.every((w) => this.answered(t.provider, w) === undefined);
      // Nothing is connected just now (a Mac that sleeps): it may be again. Nor is a card about texts over before the first look at them.
      const mayBe = !open && unanswered && provider?.id === t.provider && (this.texts === undefined || t.covers.some(isRead));
      if (mayBe && !away) continue;
      const fits = open && t?.provider === open.provider;
      const place = !chatId || (found.message.chatId === chatId && !this.d.chats.wroteSince(found.message));
      if (fits && unanswered && !there && !away && place && open.covers.every((w) => t!.covers.includes(w))) {
        there = true;
        if (chatId) this.waits(found.message);
      } else {
        if (fits) replaced = true;
        // A chat that waits for it gets the new one.
        const waits = kvGet(this.d.db, WAITING) === found.message.id && !away && !this.d.chats.wroteSince(found.message);
        if (fits && !chatId && waits) chatId = found.message.chatId;
        completeCard(this.d.chats, found, (c) => void (c.skipped = true));
      }
    }
    if (!open || there) return;
    // A time ahead of now is from a clock that was wrong.
    const since = this.d.now() - Number(kvGet(this.d.db, ASKED) ?? 0);
    if (!replaced && !chatId && since >= 0 && since < AGAIN_MS) return;
    kvSet(this.d.db, ASKED, String(this.d.now()));
    // Should this one go unanswered too, the check-in says so again.
    const said = (kvGet(this.d.db, SAID) ?? "").split(" ").filter((x) => x !== `${open.provider}:gone`);
    kvSet(this.d.db, SAID, said.join(" "));
    const m = this.d.chats.addMessage(chatId ?? this.d.chats.mainChatId(), "system", [
      { type: "card", card: CARD, training: { ...open, ...words(open.provider, open.covers) } },
    ]);
    if (chatId) this.waits(m);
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
      // Not when they've written something else since, or put the chat away.
      const waits = kvGet(this.d.db, WAITING) === messageId && !this.d.chats.wroteSince(found.message);
      if (allow && read.length && waits && !this.d.chats.get(found.message.chatId).archived)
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
    kvSet(this.d.db, SAID, "");
  }

  /** For the switch in the app: the provider in use, if it may train, and what may go there. Without one there's nothing to switch. */
  state(): TrainingState {
    const provider = this.d.provider("any");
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

  /** The switch: one answer for what it named when it was shown, and no more. */
  async set(allow: boolean, shown: readonly Covered[]): Promise<TrainingState> {
    const { provider, covers } = this.state();
    const both = covers?.filter((w) => shown.includes(w)) ?? [];
    if (provider && both.length) {
      await this.save(provider, both, allow);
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
