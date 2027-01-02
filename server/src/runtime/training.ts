// "Ask once there" (decided 2027-01-01): a model's provider may train on what it gets, and a person's texts hold what others
// wrote. So the owner is asked with a card, once for each such provider; only a yes sends them there. Kept in settings.json
// (training), by provider and by what the answer covers.
import { actOnCard, type CardPart, completeCard, findCard } from "../chats/cards.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { Message } from "../protocol/models.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { ProviderId } from "./providers.ts";

/** What an answer can cover. */
export type Covered = NonNullable<CardPart["training"]>["covers"][number];

const CARD = "training";
/** When the question nobody has answered was last put. */
const ASKED = "training.askedAt";
/** Gone unanswered (another model, a guest), it comes back at most this often. */
const AGAIN_MS = 7 * 86_400_000;
const TITLE = "Find promises in your texts?";
const INCLUDED =
  "That would include your texts that name a day or time and a few around them, new texts in chats with an open promise, and what other people wrote.";
const FREE = `You're using a free model. Its provider may use what it gets to train its models. ${INCLUDED}`;
const GEMINI = `You're using Google Gemini with your own key. If the key is on Google's free tier, Google may use what it gets to improve its products, and people there may read it. ${INCLUDED}`;

export interface TrainingDeps {
  db: Db;
  chats: ChatStore;
  file: Pick<SettingsFile, "value" | "update">;
  /** The provider of the model that would get it, unless it doesn't train on it. `known` false: nobody could say. */
  provider(): { id: ProviderId; known: boolean } | undefined;
  now(): number;
}

export class Training {
  constructor(private readonly d: TrainingDeps) {}

  private answered(provider: string, what: Covered): boolean | undefined {
    return this.d.file.value.training?.[provider]?.[what];
  }

  /** The model in use may have it: its provider doesn't train on it, or the owner said yes. */
  allowed(what: Covered): boolean {
    const provider = this.d.provider();
    return !provider || this.answered(provider.id, what) === true;
  }

  /** The question for the provider in use, if it's open and not there yet; any other one still there is over. */
  ask(what: Covered, needed: boolean): void {
    const provider = needed ? this.d.provider() : undefined;
    if (provider && !provider.known) return;
    const open = provider && this.answered(provider.id, what) === undefined ? provider.id : undefined;
    let there = false;
    for (const found of this.d.chats.openCards(CARD)) {
      if (open && !there && found.card.training?.provider === open) there = true;
      else completeCard(this.d.chats, found, (c) => void (c.skipped = true));
    }
    // A time ahead of now is from a clock that was wrong.
    const since = this.d.now() - Number(kvGet(this.d.db, ASKED) ?? 0);
    if (!open || there || (since >= 0 && since < AGAIN_MS)) return;
    kvSet(this.d.db, ASKED, String(this.d.now()));
    const text = open === "google" ? GEMINI : FREE;
    this.d.chats.addMessage(this.d.chats.mainChatId(), "system", [
      { type: "card", card: CARD, training: { provider: open, covers: [what], title: TITLE, text } },
    ]);
  }

  answer(messageId: string, allow: boolean): Promise<Message> {
    const found = findCard(this.d.chats, messageId, CARD, { open: true });
    return actOnCard(found, async () => {
      const { provider, covers } = found.card.training!;
      const answers = Object.fromEntries(covers.map((what) => [what, allow]));
      await this.d.file.update((d) => void (d.training = { ...d.training, [provider]: { ...d.training?.[provider], ...answers } }));
      kvSet(this.d.db, ASKED, "0");
      return completeCard(this.d.chats, found, (c) => void (allow || (c.declined = true)));
    });
  }

  /** Turned on again by hand: a "Keep off" is asked about again. */
  async askAgain(what: Covered): Promise<void> {
    kvSet(this.d.db, ASKED, "0");
    if (!Object.values(this.d.file.value.training ?? {}).some((a) => a[what] === false)) return;
    await this.d.file.update((d) => {
      for (const answers of Object.values(d.training ?? {})) if (answers[what] === false) delete answers[what];
    });
  }
}
