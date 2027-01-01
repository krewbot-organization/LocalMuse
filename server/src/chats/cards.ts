import { RpcError } from "../core/errors.ts";
import type { Message } from "../protocol/models.ts";
import type { ChatStore } from "./chat-store.ts";

export type CardPart = Extract<Message["parts"][number], { type: "card" }>;
export type CardKind = CardPart["card"];

const WHAT: Record<CardKind, string> = {
  tailscale_signin: "a Tailscale card",
  skill_created: "a new-skill card",
  vault_request: "a vault request",
  connector_request: "a connector request",
  browser: "a browser card",
  browser_login: "a login card",
  mac_access: "an access request",
  cookie_import: "a cookie import card",
  browser_profile: "a browser profile card",
  site_login: "a site login card",
  browser_access: "a Chrome access card",
  setup: "a setup card",
  settings_changed: "a settings card",
  secret_request: "a secret card",
  notice: "a notice",
  stuck: "a stopped task",
  bug_report: "a bug report card",
  training: "a question about what a model may get",
  free_limit: "a sign-in card",
  model_limit: "a card saying the model provider's limit was reached",
  schedule_changed: "a scheduled task card",
  started_fresh: "a Started fresh divider",
  made: "cards for what it made",
};

export interface FoundCard {
  message: Message;
  card: CardPart;
}

/** Cards being acted on right now (so a double tap doesn't run the action twice). */
const busy = new Set<string>();

/**
 * The card of this kind in a system message (the agent's request cards: vault, connector, login, Mac
 * access, cookie import). With `open`, refuses a card that's done or being acted on.
 */
export function findCard(chats: ChatStore, messageId: string, kind: CardKind, opts: { open?: boolean } = {}): FoundCard {
  const message = chats.getMessage(messageId);
  const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card === kind);
  if (message.author !== "system" || !card) throw RpcError.conflict(`That message isn't ${WHAT[kind]}`);
  if (opts.open && (card.done || busy.has(messageId))) throw RpcError.conflict("That's already done");
  return { message, card };
}

/** Runs the card's action once: concurrent attempts on the same card are refused until it finishes. */
export async function actOnCard<T>(found: FoundCard, act: () => Promise<T>): Promise<T> {
  const id = found.message.id;
  if (busy.has(id)) throw RpcError.conflict("That's already in progress");
  busy.add(id);
  try {
    return await act();
  } finally {
    busy.delete(id);
  }
}

/** Request cards the user can put off with "Not now" (cards.decline), and what the agent is told. */
const DECLINABLE: Partial<Record<CardKind, string>> = {
  vault_request: "adding it to the vault",
  connector_request: "connecting that service",
  browser_login: "logging in",
  mac_access: "allowing that on their Mac",
  cookie_import: "importing cookies",
  site_login: "signing the browser in from their own browser",
  secret_request: "entering that",
  bug_report: "sending a bug report",
};

/** App suggestions never hold a worker or generate a new agent turn. */
export function optionalCard(card: CardPart): boolean {
  return card.card === "bug_report" || card.access?.kind === "login-item" || card.access?.kind === "full-disk-access";
}

/** "Not now": the open request card in this message becomes done and declined. Returns what to tell the agent. */
export function declineCard(chats: ChatStore, messageId: string): { message: Message; note?: string } {
  const message = chats.getMessage(messageId);
  const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card in DECLINABLE);
  if (message.author !== "system" || !card) throw RpcError.conflict("That message isn't a request card");
  if (card.done || busy.has(messageId)) throw RpcError.conflict("That's already done");
  completeCard(chats, { message, card }, (c) => void (c.declined = true));
  if (optionalCard(card)) return { message };
  if (card.login?.newPassword)
    return {
      message,
      note: card.login.rejected
        ? `The user gave up setting a new password on ${card.login.site}: the site refused it ("${card.login.rejected}").`
        : `The user dismissed the card for setting a new password on ${card.login.site}. Don't ask again unless they bring it up.`,
    };
  return { message, note: `The user said "not now" to ${DECLINABLE[card.card]}. Don't ask again unless they bring it up.` };
}

/**
 * A new message moves on from the chat's open request cards (decisions of 2026-11-17): each is closed as
 * skipped, and the agent is told on that message’s turn, so it asks again if it still needs one.
 */
const SKIPPABLE: Partial<Record<CardKind, string>> = { ...DECLINABLE, browser_profile: "choosing a Chrome profile" };

// Only requests that return an answer to the agent block a worker. Bug reports and
// the optional launch-at-login suggestion belong to the app.
const WORKER_CARDS = [...Object.keys(SKIPPABLE).filter((k) => k !== "bug_report"), "browser", "browser_access"];
export function workerRequest(chats: ChatStore, chatId: string) {
  // Showing a page offers a view. Let the finished worker pass it to the parent.
  // Active takeover is checked separately by pauseForInput.
  return chats
    .openCardsIn(chatId, WORKER_CARDS)
    .find(({ card }) => !optionalCard(card) && !(card.card === "browser" && card.browser && !card.browser.botCheck && !card.browser.signup))
    ?.message;
}

/** Retire pending worker controls without attributing a decision to the user or waking the agent. */
export function retireWorkerCards(chats: ChatStore, chatId: string): void {
  for (const found of chats.openCardsIn(chatId, [...WORKER_CARDS, "bug_report", "stuck"])) {
    completeCard(chats, found, (card) => void (card.skipped = true));
  }
}

export function skipOpenCards(chats: ChatStore, chatId: string) {
  const found = chats.openCardsIn(chatId, Object.keys(SKIPPABLE)).filter((f) => !busy.has(f.message.id));
  const notes: string[] = [];
  for (const f of found) {
    completeCard(chats, f, (c) => void (c.skipped = true));
    if (optionalCard(f.card)) continue;
    const what = f.card.login ? `logging in to ${f.card.login.site}` : SKIPPABLE[f.card.card];
    notes.push(`The user moved on without ${what}: that card is closed. Ask again only if you still need it.`);
  }
  return { found, notes };
}

/** Marks the card done (with any extra fields) and updates the message on every device. */
export function completeCard(chats: ChatStore, found: FoundCard, update?: (card: CardPart) => void): Message {
  found.card.done = true;
  update?.(found.card);
  chats.updateMessage(found.message);
  return found.message;
}
