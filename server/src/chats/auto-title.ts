// Automatic chat titles (beta feedback, 2026-11-25: chats stayed "New chat"). After a side chat's first exchange,
// while it still has the default title, a short background run on the fast model names it from the first message
// and reply, in their language. It runs as a hidden turn (no transcript, every tool refused), so it works on every
// engine and provider. A title the person set is never replaced, and the main chat keeps its own.
import type { ChatStore } from "./chat-store.ts";
import type { HiddenTurn, HiddenTurnResult } from "../turns/turn-runner.ts";
import type { Message } from "../protocol/models.ts";
import { logger } from "../core/log.ts";

const log = logger("chat-title");

/** What `ChatStore.create` names a chat nobody named. */
export const DEFAULT_TITLE = "New chat";
/** Tries per chat (a failed run, or a reply that isn't a title): after that it stays as it is. */
const MAX_TRIES = 2;
const EXCERPT = 1200;

export interface ChatTitlerDeps {
  chats: ChatStore;
  runHidden(t: HiddenTurn): Promise<HiddenTurnResult>;
  fastModel(): string | undefined;
  modelReady(): boolean;
  timeZone(): string;
}

export class ChatTitler {
  private tries = new Map<string, number>();
  private running = new Set<string>();

  constructor(private d: ChatTitlerDeps) {}

  /** After a turn in `chatId`: names it if it's a side chat still called "New chat" with an exchange to go by. */
  async maybeTitle(chatId: string): Promise<string | undefined> {
    if (this.running.has(chatId) || (this.tries.get(chatId) ?? 0) >= MAX_TRIES || !this.d.modelReady()) return;
    if (!this.d.chats.exists(chatId)) return;
    const chat = this.d.chats.get(chatId);
    if (chat.kind !== "side" || chat.title !== DEFAULT_TITLE) return;
    const exchange = firstExchange(this.d.chats.listMessages(chatId, { limit: 20 }).messages);
    if (!exchange) return;

    this.running.add(chatId);
    this.tries.set(chatId, (this.tries.get(chatId) ?? 0) + 1);
    try {
      const result = await this.d.runHidden({
        chatId,
        passId: `chat-title ${chatId}`,
        prompt: prompt(exchange.user, exchange.agent),
        model: this.d.fastModel(),
        timeZone: this.d.timeZone(),
        // No tools, and none of the engine's own: it answers with a title, and every call would be refused. Offered, the
        // definitions were about 90% of each call's text.
        onlyTools: [],
        listedForm: {},
        refuse: () => "Naming the chat: answer with the title only, no tools.",
        // Its own prompt only (decided 2026-11-30): naming a chat needs neither the assistant's instructions nor its memory.
        systemPrompt: "You name the chats in KrewBot's chat list.",
      });
      const title = result.ok ? cleanTitle(result.text) : undefined;
      if (!title) {
        log.info("no title", { chatId, error: result.error });
        return;
      }
      // Named by the person while this ran (or deleted): theirs stays.
      if (!this.d.chats.exists(chatId) || this.d.chats.get(chatId).title !== DEFAULT_TITLE) return;
      this.d.chats.rename(chatId, title);
      return title;
    } catch (err) {
      log.warn("titling failed", { chatId, error: String(err) });
    } finally {
      this.running.delete(chatId);
    }
  }
}

/** The person's first message and the first reply with text, as plain text. */
export function firstExchange(messages: Message[]): { user: string; agent: string } | undefined {
  const text = (m: Message) =>
    m.parts
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n")
      .trim();
  const userIndex = messages.findIndex((m) => m.author === "user" && text(m));
  if (userIndex < 0) return;
  const agent = messages.slice(userIndex + 1).find((m) => m.author === "agent" && m.status === "complete" && text(m));
  if (!agent) return;
  return { user: text(messages[userIndex]!).slice(0, EXCERPT), agent: text(agent).slice(0, EXCERPT) };
}

function prompt(user: string, agent: string): string {
  return [
    "Name this conversation for the chat list. Reply with the title only: 2 to 6 words, in the language the person",
    "wrote in, no quotes, no ending punctuation, no emoji. Don't use any tools, and don't answer the conversation itself.",
    "",
    "<first-message>",
    user,
    "</first-message>",
    "<first-reply>",
    agent,
    "</first-reply>",
  ].join("\n");
}

/** The model's answer as a title: its first line, without quotes, labels or ending punctuation; undefined if unusable. */
export function cleanTitle(raw: string): string | undefined {
  let t =
    raw
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l) ?? "";
  t = t.replace(/^(title|titolo|titre|título)\s*:\s*/i, "");
  t = t.replace(/^[*_#>\s]+|[*_\s]+$/g, "");
  t = t.replace(/^["'“”‘’«»`]+|["'“”‘’«»`]+$/g, "").trim();
  t = t.replace(/[.!?;:,]+$/, "").trim();
  if (!t || t.toLowerCase() === DEFAULT_TITLE.toLowerCase()) return;
  if (t.split(/\s+/).length > 10) return;
  return t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t;
}
