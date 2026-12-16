import { z } from "zod";
import type { Services } from "../../app.ts";
import { completeCard } from "../../chats/cards.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import { CATALOG } from "../../connections/connections.ts";
import type { EventHub } from "../../core/events.ts";
import {
  CONNECTION_IDS,
  type ConnectionId,
  MAIL_PROVIDERS,
  type MailProvider,
  SETUP_KINDS as KINDS,
  type SetupKind,
} from "../../protocol/models.ts";
import { defineTool } from "../endpoint.ts";

/** A setup card's offer: the kind, and for `connection` what it connects. */
export interface SetupOffer {
  what: SetupKind;
  /** Older cards may name Google or Outlook connections, which are now apps through Composio. */
  connections?: string[];
  /** With `imap`: which mail service. */
  provider?: MailProvider;
  /** When the card was shown: a mail card is done once a mail account is added after it. */
  since?: number;
}

const PROVIDER_NAMES: Record<MailProvider, string> = { icloud: "iCloud Mail", yahoo: "Yahoo Mail", other: "your mail" };

const WHAT: Record<Exclude<SetupKind, "connection">, string> = {
  google: "connect Gmail and Google Calendar (now through Composio)",
  microsoft: "connect Outlook (now through Composio)",
  mail: "connect an iCloud, Yahoo or other mail account",
  iphone: "use KrewBot on an iPhone",
  mac: "use KrewBot on another Mac",
  tailscale: "reach KrewBot over your own tailnet (Tailscale)",
  model: "connect or change the model",
  web_search: "add a web search key",
  passcode: "set the passcode",
};

const isCurrent = (id: string): id is ConnectionId => (CONNECTION_IDS as readonly string[]).includes(id);

/**
 * The connections a card connects: its own list, or what an older card's kind meant. Google and Outlook
 * ones from before they became Composio apps aren't built-in connections any more: an old card for them has nothing left to do.
 */
export function offeredConnections(offer: SetupOffer): ConnectionId[] {
  switch (offer.what) {
    case "connection":
      return (offer.connections ?? []).filter(isCurrent);
    case "mail":
      return ["imap"];
    default:
      return [];
  }
}

/** What a card offers, in words ("connect Gmail and Google Calendar"). */
export function describeOffer(offer: SetupOffer): string {
  if (offer.what !== "connection") return WHAT[offer.what];
  return `connect ${offeredConnections(offer)
    .map((c) => (c === "imap" && offer.provider ? PROVIDER_NAMES[offer.provider] : CATALOG[c].name))
    .join(" and ")}`;
}

/**
 * Which setup is done already (the card shows the live state from the server's info). A connection is
 * done when it has an account that works (or, for an Apple app, it's on); every one a card lists must be.
 */
export function setupDone(s: Services): (offer: SetupOffer) => boolean {
  return (offer) => {
    const devices = s.devices.list();
    const info = s.info();
    const connected = (id: ConnectionId) => {
      const c = s.connections.get(id);
      // One connection holds every other mail service: it's done only by an account added since the card.
      if (id === "imap") return offer.since !== undefined && c.accounts.some((a) => a.status === "ok" && a.connectedAt >= offer.since!);
      return c.usesAccounts ? c.accounts.some((a) => a.status === "ok") : c.connected;
    };
    switch (offer.what) {
      case "google":
      case "microsoft":
        return true;
      case "connection":
      case "mail":
        return offeredConnections(offer).every(connected);
      case "iphone":
        return devices.some((d) => d.platform === "iphone");
      case "mac":
        return devices.some((d) => d.platform === "mac" && !d.isHost);
      case "tailscale":
        return info.tailscale.state === "running";
      case "model":
        return false; // changing it is always possible
      case "web_search":
        return info.webSearch.tavilyKey || !!info.webSearch.service;
      case "passcode":
        return info.passcode.set;
    }
  };
}

/**
 * Setup is available whenever a task needs it.
 */
export function setupTools(
  chats: ChatStore,
  done: () => (offer: SetupOffer) => boolean,
  s: Pick<Services, "connections" | "settings" | "turns">,
) {
  const kinds = KINDS.filter((k) => k !== "connection")
    .map((k) => `"${k}" (${WHAT[k as Exclude<SetupKind, "connection">]})`)
    .join(", ");
  return [
    defineTool({
      name: "offer_setup",
      core: true,
      title: "Offer setup",
      description: `Show the user a card that opens a piece of setup on their device. "connection" connects one built-in service, in \`connections\`: ${CONNECTION_IDS.join(", ")}. Other apps (Gmail, Google Calendar, Google Drive, Outlook and the rest) are connected with connector_request. The others: ${kinds}. "name" posts a one-time invitation to name KrewBot when the user simply thanks you after a useful result. Show the card in the same reply as soon as the user's request needs it; don't ask first. Sign-ins happen in the user's browser; secrets are typed on the card's screen, never in the chat. For Messages on the Mac use mac_request_access.`,
      input: {
        what: z.enum([...KINDS, "name"] as const),
        connections: z
          .array(z.enum(CONNECTION_IDS))
          .min(1)
          .optional()
          .describe('With "connection": what to connect, e.g. ["imap"] or ["apple_calendar"]'),
        provider: z
          .enum(MAIL_PROVIDERS)
          .optional()
          .describe('With ["imap"]: the mail service (icloud, yahoo, or other for any IMAP server)'),
        reason: z.string().min(3).max(300).describe("One line on what it gives them, shown on the card"),
      },
      handler: (ctx, { what, connections, provider, reason }) => {
        if (what === "name") {
          const key = "krewbot-name-invite";
          const history = chats.listMessages(ctx.chatId, { limit: 50 }).messages;
          const current = history.findLastIndex((m) => m.author === "user");
          const previous = history[current - 1];
          // Fail closed on ambiguous follow-ups: a city, another task or an attachment
          // can continue the work even when the previous reply ended with a period.
          const parts = history[current]?.parts;
          const closing =
            parts?.length === 1 &&
            parts[0]?.type === "text" &&
            /^(?:(?:thanks|thank you)(?: so much)?|grazie(?: mille)?|👍|🙏)[.!\s]*$/iu.test(parts[0].text.trim());
          // If the user already brought up naming (including a refusal), leave it to them.
          // Only offer while the entire first conversation is still in view.
          const namingDiscussed = history.some(
            (m) =>
              m.author === "user" &&
              m.parts.some((p) => p.type === "text" && /\b(?:(?:re)?nam(?:e|ing)|call you|never ask(?: me)? again)\b/i.test(p.text)),
          );
          // A clarification is still work in progress. This turn itself owns one active slot.
          const reply = previous?.parts
            .filter((p) => p.type === "text")
            .map((p) => p.text)
            .join("")
            .trim();
          if (
            !closing ||
            previous?.author !== "agent" ||
            previous.status !== "complete" ||
            previous.clientMsgId?.startsWith("krewbot-") ||
            !history.slice(0, current).some((m) => m.author === "user") ||
            namingDiscussed ||
            chats.openCardsIn(ctx.chatId, ["connector_request", "setup", "mac_access"]).length > 0 ||
            !reply ||
            /[?？؟][\s"'”’)*_]*$/u.test(reply) ||
            s.turns.busyCount() > 1 ||
            ctx.chatId !== chats.mainChatId() ||
            chats.askerOf(ctx.chatId) ||
            s.settings.file.value.assistantName ||
            !history.some((m) => m.clientMsgId === "krewbot-welcome") ||
            chats.findByClientId(ctx.chatId, key)
          )
            return { text: "Skip naming. Do not ask again." };
          chats.addMessage(ctx.chatId, "agent", [{ type: "text", text: "By the way, want to give me a name?" }], "complete", key);
          return { text: "The invitation is visible. Do not repeat it or ask anything else." };
        }
        const offer: SetupOffer =
          what === "connection" ? { what, connections: [...new Set(connections ?? [])], ...(provider ? { provider } : {}) } : { what };
        const card = {
          what,
          reason,
          ...(what === "connection" ? { connections: [...new Set(connections ?? [])] } : {}),
          ...(provider ? { provider } : {}),
        };
        if (what === "connection") {
          const ids = offer.connections!;
          if (!ids.length) return { text: 'Say which: `connections`, e.g. ["apple_calendar"].', isError: true };
          if (ids.includes("imap") && !provider)
            return { text: 'Say which mail service: `provider` "icloud", "yahoo" or "other".', isError: true };
          if (provider && !ids.includes("imap")) return { text: "`provider` goes only with imap.", isError: true };
          if (ids.length > 1) return { text: "Offer one connection per card.", isError: true };
          const missing = ids.filter(isCurrent).filter((id) => !s.connections.get(id).available);
          if (missing.length)
            return {
              text: `${missing.map((id) => CATALOG[id].name).join(" and ")} works only while KrewBot is open on the user's Mac.`,
              isError: true,
            };
        }
        if (done()(offer)) {
          return {
            text:
              what === "connection"
                ? `Already done: ${offer
                    .connections!.filter(isCurrent)
                    .map((id) => CATALOG[id].name)
                    .join(
                      " and ",
                    )} ${offer.connections!.length > 1 ? "are" : "is"} connected. Another account of one is added in Settings → Connections, on its row's Add account.`
                : `Already done: no need to ${describeOffer(offer)}.`,
          };
        }
        chats.addMessage(ctx.chatId, "system", [{ type: "card", card: "setup", setup: card }]);
        return { text: `A card offering to ${describeOffer(offer)} is showing in the chat.` };
      },
    }),
  ];
}

/** The changes that can finish a piece of setup. */
const SETUP_CHANGES = new Set(["device.upserted", "account.upserted", "connections.changed", "server.updated"]);

/**
 * When the user finishes what an open setup card offered (a device pairs, an account connects, a key is
 * saved), the card becomes done and the agent is told so it can carry on (decision of 2026-11-08), as
 * with the Messages card.
 */
export function watchSetupCards(
  events: EventHub,
  chats: ChatStore,
  done: () => (offer: SetupOffer) => boolean,
  tellAgent: (chatId: string, text: string, asker?: string) => void,
): () => void {
  const sweep = (tell: boolean) => {
    const open = chats.openCards("setup");
    if (!open.length) return;
    const isDone = done();
    for (const found of open) {
      const offer = found.card.setup;
      if (!offer || !isDone({ ...offer, since: found.message.createdAt })) continue;
      completeCard(chats, found);
      if (tell)
        tellAgent(
          found.message.chatId,
          `The user finished the setup your card offered (${describeOffer(offer)}). Carry on.`,
          chats.personOf(found.message.id),
        );
    }
  };
  // Cards finished before this server started (or before this watcher existed) are old news: mark them
  // done without telling the agent.
  sweep(false);
  return events.subscribe((e) => {
    if (SETUP_CHANGES.has(e.type)) sweep(true);
  });
}
