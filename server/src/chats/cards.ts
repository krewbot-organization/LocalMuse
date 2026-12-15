import { RpcError } from "../core/errors.ts";
import type { Message } from "../protocol/models.ts";
import type { ChatStore } from "./chat-store.ts";

export type CardPart = Extract<Message["parts"][number], { type: "card" }>;
export type CardKind = CardPart["card"];

// A task keeps ownership of these requests even when displayed in the originating conversation.
export const TASK_REQUESTS: CardKind[] = [
  "vault_request",
  "connector_request",
  "browser",
  "browser_login",
  "mac_access",
  "cookie_import",
  "browser_profile",
  "site_login",
  "browser_access",
  "secret_request",
  "setup",
  "bug_report",
  "tailscale_signin",
];
export const TASK_CARDS: CardKind[] = [...TASK_REQUESTS, "stuck", "free_limit", "model_limit"];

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

/** "Not now": the open request card in this message becomes done and declined. Returns what to tell the agent. */
export function declineCard(chats: ChatStore, messageId: string): { message: Message; note?: string } {
  const message = chats.getMessage(messageId);
  const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card in DECLINABLE);
  if (message.author !== "system" || !card) throw RpcError.conflict("That message isn't a request card");
  if (card.done || busy.has(messageId)) throw RpcError.conflict("That's already done");
  completeCard(chats, { message, card }, (c) => void (c.declined = true));
  // Start at login is offered by KrewBot itself, not asked for by the agent: nothing to tell it.
  if (card.access?.kind === "login-item") return { message };
  // A bug report the user didn't send is simply dropped: a reply about it would only be noise.
  if (card.card === "bug_report") return { message };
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
 * skipped, and the agent is told on its next turn (takeSkippedNotes), so it asks again if it still needs one.
 */
const SKIPPABLE: Partial<Record<CardKind, string>> = { ...DECLINABLE, browser_profile: "choosing a Chrome profile" };
const skippedNotes = new Map<string, string[]>();

export function skipOpenCards(chats: ChatStore, chatId: string): FoundCard[] {
  const found = chats.openCardsIn(chatId, Object.keys(SKIPPABLE)).filter((f) => !busy.has(f.message.id));
  const notes = skippedNotes.get(chatId) ?? [];
  for (const f of found) {
    completeCard(chats, f, (c) => void (c.skipped = true));
    // Start at login is offered by KrewBot itself, not asked for by the agent; an ignored bug report is
    // simply dropped (design §21).
    if (f.card.access?.kind === "login-item" || f.card.card === "bug_report") continue;
    const what = f.card.login ? `logging in to ${f.card.login.site}` : SKIPPABLE[f.card.card];
    notes.push(`The user moved on without ${what}: that card is closed. Ask again only if you still need it.`);
  }
  if (notes.length) skippedNotes.set(chatId, notes);
  return found;
}

/** What the agent should hear about cards the user moved on from (once). */
export function takeSkippedNotes(chatId: string): string[] {
  const notes = skippedNotes.get(chatId) ?? [];
  skippedNotes.delete(chatId);
  return notes;
}

/** Marks the card done (with any extra fields) and updates the message on every device. */
export function completeCard(chats: ChatStore, found: FoundCard, update?: (card: CardPart) => void): Message {
  found.card.done = true;
  update?.(found.card);
  chats.updateMessage(found.message);
  return found.message;
}
