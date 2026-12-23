import type { OwnNotes } from "./own-notes.ts";
import { EXPECTS_ANSWER, type SentHook } from "../endpoint.ts";
import { z } from "zod";
import { widen } from "../../search/search-words.ts";
import type { Approvals } from "../../approvals/approvals.ts";
import { describeCall } from "../../apps/describe-call.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Connections } from "../../connections/connections.ts";
import type { MacAccess } from "../../mac/mac-access.ts";
import type { MacBridge } from "../../mac/mac-bridge.ts";
import type { ConnectionId, MacAccessKind } from "../../protocol/models.ts";
import { withApproval } from "../approval.ts";
import { sensitiveKinds } from "../../telemetry/mask.ts";
import { localToInstant, withSeconds } from "../../schedules/recurrence.ts";
import { defineTool, type McpCallContext, type McpTool, type ToolResult } from "../endpoint.ts";

const iso = z.string().max(40).describe("Local date-time in the user's time zone, like 2026-11-07T15:00");

/** The arguments that are times. */
const TIMES = ["from", "to", "start", "end", "due"];
/**
 * Local times ("2026-11-07T15:00") as the instants they are in the user's time zone, whatever the Mac's. One with an
 * offset stays that instant; so does an all-day event's date, which has no time zone.
 */
export function macTimes(args: Record<string, unknown>, timeZone: string): Record<string, unknown> {
  const out = { ...args };
  for (const key of TIMES) {
    const m =
      typeof args[key] === "string" ? /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(args[key].trim()) : null;
    if (!m) {
      // Copied from another tool, it may have no seconds, which older Mac apps can't read.
      if (typeof args[key] === "string") out[key] = withSeconds(args[key].trim());
      continue;
    }
    const event = key === "start" || key === "end";
    if (event && (args.allDay === true || !m[2])) out[key] = m[1];
    else out[key] = new Date(localToInstant(`${m[1]}T${m[2] ?? "00:00"}`, timeZone)).toISOString().replace(".000Z", "Z");
  }
  return out;
}

const eventId = z.string().min(1).max(300);
const future = z.boolean().optional().describe("A repeating event: true changes this one and every later one; otherwise only this one");

/** Only its digits (to compare phone numbers however they're written). */
const digits = (s: string) => s.replace(/\D/g, "");

/** A phone number as people write one: digits with spaces, dashes, dots, brackets and a leading +, nothing else. */
const PLAIN_PHONE = /^\+?[\d ().-]{7,24}$/;
const PLAIN_EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;
/** Numbers in a message: runs of digits and those separators, with no digit on either side. */
const PHONE_IN_TEXT = /(?<![\d+])\+?\d[\d ().-]{5,22}\d(?!\d)/g;
/** Addresses in a message, whole (no address characters on either side). */
const EMAIL_IN_TEXT = /(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}(?![a-z0-9.-]*[a-z0-9])/g;
/** How recent the message giving a new detail must be. */
const NEW_DETAIL_DAYS = 30;
/** A date or a time, not a phone number ("2026-12-23 10", "12/20/2026"). */
const DATE_LIKE = /^(?:19|20)\d\d[-/.]\d\d?[-/.]\d\d?|^\d\d?[-/.]\d\d?[-/.](?:19|20)?\d\d\b/;
/**
 * The message came from this saved number: the same digits, or, when the card has it without a country code, the
 * sender's number with one in front.
 */
const sameSender = (savedNumber: string, sender: string) => {
  const a = digits(savedNumber);
  const b = digits(sender);
  if (a.length < 7) return false;
  if (a === b) return true;
  return !savedNumber.trim().startsWith("+") && b.length > a.length && b.length - a.length <= 3 && b.endsWith(a);
};
/**
 * The number the agent gives is the one in the message: the same digits, at least 10, or the message's number without
 * a country code and the sender's own country code in front.
 */
const sameNew = (inText: string, wanted: string, sender: string) => {
  const a = digits(inText);
  if (wanted.length < 10 || a.length < 7) return false;
  if (a === wanted) return true;
  if (inText.trim().startsWith("+") || a.startsWith("0")) return false;
  const s = digits(sender);
  return s.length > 10 && wanted === s.slice(0, s.length - 10) + a && a.length === 10;
};
/** The same number, written with or without its country code (1–3 digits) in front. */
const samePhone = (a: string, b: string) => {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 7 && (short === long || (short.length >= 10 && long.length - short.length <= 3 && long.endsWith(short)));
};

/** A message asking for money, a code or urgent help: a new number in it is only told, never added without a card. */
const RISKY =
  /[$€£₹¥₪₩₽]|\b(?:geld|dinero|argent|soldi|dinheiro|pagar|zahlen|payer|código|codice|urgente|dringend|money|pay|paid|payment|venmo|zelle|paypal|cash ?app|wire|transfer|bank|card|gift ?cards?|bitcoin|crypto|loan|lend|code|otp|verification|verify|pin|password|urgent|emergency|asap|right now|help me|stuck|hospital|arrested|bail|lawyer|dollars?|euros?|pounds?|broke)/i;

/** The longest text of its own note KrewBot replaces without a card: the undo keeps it whole. */
const OWN_NOTE_UNDO = 20_000;

/** Tools that do something on the Mac (rather than read). */
const CHANGES = new Set([
  "mac_calendar_create",
  "mac_calendar_update",
  "mac_calendar_delete",
  "mac_reminder_create",
  "mac_reminder_complete",
  "mac_reminder_update",
  "mac_note_create",
  "mac_note_edit",
  "mac_clipboard_write",
  "mac_message_send",
  "mac_contact_create",
  "mac_contact_update",
  "mac_contact_add",
]);

/** Tools that could show the screen, the clipboard or what any file holds: a card first, with Always (kinds.ts). */
const ASKS: Record<string, string> = {
  mac_window_screenshot: "mac-screenshot",
  mac_clipboard_read: "mac-clipboard",
  mac_spotlight: "mac-spotlight",
  // Changing a note the person wrote can lose what was there: a card first, with Always.
  mac_note_edit: "mac-note-edit",
};

/** The Apple apps' tools and what each needs in Settings → Connections. */
const APPLE: Record<string, [ConnectionId, string]> = {
  mac_calendar_events: ["apple_calendar", "read_events"],
  mac_calendar_create: ["apple_calendar", "create_events"],
  mac_calendar_update: ["apple_calendar", "change_events"],
  mac_calendar_delete: ["apple_calendar", "change_events"],
  mac_reminders_list: ["apple_reminders", "read_reminders"],
  mac_reminder_create: ["apple_reminders", "change_reminders"],
  mac_reminder_complete: ["apple_reminders", "change_reminders"],
  mac_reminder_update: ["apple_reminders", "change_reminders"],
  mac_contacts_search: ["apple_contacts", "read_contacts"],
  mac_contact_create: ["apple_contacts", "change_contacts"],
  mac_contact_update: ["apple_contacts", "change_contacts"],
  mac_contact_add: ["apple_contacts", "change_contacts"],
};

/** The macOS permission each tool needs, checked before its approval card (decisions of 2026-11-15). */
const NEEDS: Record<string, MacAccessKind> = {
  mac_calendar_events: "calendars",
  mac_calendar_create: "calendars",
  mac_calendar_update: "calendars",
  mac_calendar_delete: "calendars",
  mac_reminders_list: "reminders",
  mac_reminder_create: "reminders",
  mac_reminder_complete: "reminders",
  mac_reminder_update: "reminders",
  mac_contacts_search: "contacts",
  mac_window_screenshot: "screen-recording",
  mac_contact_create: "contacts",
  mac_contact_update: "contacts",
  mac_contact_add: "contacts",
  mac_message_send: "automation-messages",
};

const postal = z
  .object({
    street: z.string().max(300).optional(),
    city: z.string().max(100).optional(),
    state: z.string().max(100).optional(),
    postalCode: z.string().max(20).optional(),
    country: z.string().max(100).optional(),
  })
  .describe("A postal address; give the parts you know");
type Postal = z.infer<typeof postal>;
const oneLine = (a?: Postal) => (a ? [a.street, a.city, a.state, a.postalCode, a.country].filter(Boolean).join(", ") : "");

/** A contact card reads as what changes, not JSON. */
function contactCard(tool: string, args: Record<string, unknown>): string | undefined {
  const a = args as {
    id?: string;
    name?: string;
    organization?: string;
    phones?: string[];
    emails?: string[];
    phone?: string;
    email?: string;
    address?: Postal;
  };
  const details = [
    ...(a.phones ?? []),
    ...(a.emails ?? []),
    a.organization,
    a.phone && `phone → ${a.phone}`,
    a.email && `email → ${a.email}`,
    a.address && `${tool === "mac_contact_create" ? "" : "address → "}${oneLine(a.address)}`,
  ].filter(Boolean);
  if (tool === "mac_contact_create") return `Add contact “${a.name}”: ${details.join(" · ")}`;
  if (tool === "mac_contact_update") return `Edit contact “${a.name}” (id ${a.id}): ${details.join(" · ")}`;
  if (tool === "mac_contact_add") return `Add to contact “${a.name}” (id ${a.id}): ${details.join(" · ")} (the old one stays, marked old)`;
  return undefined;
}

/** An Apple Calendar event as the Mac describes one by its id (MacTools.swift eventDetails). */
interface MacEvent {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  calendar: string;
  repeats: boolean;
  /** The other people in it, by address or name. */
  guests: string[];
}

/** A changed or deleted event's card: which event, what changes, and who hears of it (as calendar_move's). */
function eventCard(tool: string, args: Record<string, unknown>, ev: MacEvent): string {
  const a = args as {
    title?: string;
    start?: string;
    end?: string;
    calendar?: string;
    location?: string;
    notes?: string;
    future?: boolean;
  };
  const which = ev.repeats ? (a.future ? ", this one and every later one" : ", this one only") : "";
  const told = ev.guests.length ? ` (notifies ${ev.guests.join(", ")})` : "";
  if (tool === "mac_calendar_delete") return `Delete “${ev.title}” on ${ev.start} from ${ev.calendar}${which}${told}`;
  const changes = [
    (a.start || a.end) && `time → ${a.start ?? ev.start}${a.end ? ` – ${a.end}` : ""}`,
    a.title !== undefined && `title → ${a.title}`,
    a.calendar !== undefined && `calendar → ${a.calendar}`,
    a.location !== undefined && `location → ${a.location}`,
    a.notes !== undefined && `notes → ${a.notes}`,
  ].filter(Boolean);
  return `Change “${ev.title}” on ${ev.start} in ${ev.calendar}${which}${told}: ${changes.join(" · ")}`;
}

/** Mac tools added after the first Mac apps (an older app doesn't list them). */
const LATER = ["mac_note_edit", "mac_reminder_update", "mac_calendar_update", "mac_calendar_delete"];

/** Messages is on when the Mac lists these: every Mac app version has them (the chat tools came later). */
/** The Mac's searches, and what it answers when one finds nothing (MacTools.swift). */
const SEARCHES = new Set(["mac_notes_search", "mac_messages_search", "mac_spotlight", "mac_contacts_search"]);
const EMPTY = /^(No notes match|No messages found|Nothing found|No contacts match)\b/;
/** The Mac's places an empty search elsewhere names, each with the macOS permission it needs. */
const PLACES: Record<string, MacAccessKind | undefined> = {
  mac_messages_search: undefined,
  mac_calendar_events: "calendars",
  mac_notes_search: "automation-notes",
  mac_spotlight: undefined,
};
/** How long an empty search waits for the Mac to say whether a permission is on. */
const PLACE_WAIT_MS = 2_000;

export const MESSAGES_ON = ["mac_messages_search", "mac_message_send"];
/** Mac tools that need Messages (off by default; Full Disk Access). */
export const MESSAGES_TOOLS = [
  "mac_messages_search",
  "mac_messages_chats",
  "mac_messages_read",
  "mac_messages_attachment",
  "mac_message_send",
];

/**
 * The Mac tools (design §13, decisions of 2026-11-07), run by the Mac app over its socket. Rules follow
 * permissions.md: reads, and creating events with no guests, notes and reminders, just run; sending a
 * message asks. Messages is off until the user turns it on (mac_request_access).
 */
export function macTools(
  bridge: MacBridge,
  approvals: Approvals,
  chats: ChatStore,
  connections: Connections,
  access: MacAccess,
  /** Whether the user has a Mac (this one, or a paired one): without one, no mac_* tool is offered. */
  hasMac: () => boolean = () => true,
  /** The assistant's name, for "This Mac hasn't allowed <name> to use it". */
  name: () => string = () => "KrewBot",
  /** Whether calendar_create can be used now: the one that invites guests. */
  invites: () => boolean = () => false,
  /** A text sent for the person: followed for replies. */
  sent?: SentHook,
  /** The notes KrewBot made: edited without a card. */
  own?: OwnNotes,
) {
  /** Whose Mac: the one on the asker's Apple account, never anyone else's (security #15). */
  const asker = (ctx: McpCallContext) => chats.askerOf(ctx.chatId);
  /** A card asking for a Mac permission, except in a read made for search_everywhere: that asks nothing. */
  const ask = (ctx: McpCallContext, kind: Parameters<MacAccess["ask"]>[1], reason: string) =>
    ctx.quiet ? `${reason} (not asked: it needs the person's OK)` : access.ask(ctx.chatId, kind, reason);
  /**
   * Runs it on the asker's Mac, saying which Mac it ran on; one that needs a permission macOS hasn't granted asks
   * with a card and stops (design §13).
   */
  const call = async (ctx: McpCallContext, tool: string, title: string, args: Record<string, unknown>) => {
    const account = asker(ctx);
    const r = await bridge.call(tool, macTimes(args, ctx.timeZone), CHANGES.has(tool), undefined, account);
    // `needs` kept: an approved call that stopped here stays approved (withApproval).
    if (r.needs) return { text: ask(ctx, r.needs, `${title}: macOS needs your OK on your Mac first.`), isError: true, needs: r.needs };
    const mac = bridge.nameOf(account);
    // The Mac app matches the words as written; how to widen an empty search is said here (no Mac update needed).
    const query = typeof args.query === "string" ? args.query : "";
    const empty = SEARCHES.has(tool) && EMPTY.test(r.text);
    // An older Mac app looks for `query` in the text only.
    const byName =
      empty && tool === "mac_messages_search" && query && !args.contact ? " For a person's messages, give their name as `contact`." : "";
    const text = empty && query ? `${r.text}${widen(query, true)}${byName}` : r.text;
    return { ...r, text: mac ? `${text}\n(Ran on ${mac}.)` : text, ...(empty && tool !== "mac_contacts_search" ? { empty } : {}) };
  };
  /**
   * A note KrewBot made and the person hasn't touched since (its text is as KrewBot left it): changed without a card,
   * said, with what it held before so it can be put back. Anything else asks, as a note of the person's does.
   */
  const readNote = (ctx: McpCallContext, id: unknown) => call(ctx, "mac_note_read", "Read a note", { id });
  const editNote = async (ctx: McpCallContext, title: string, args: Record<string, unknown>) => {
    const card = () =>
      withApproval(approvals, ctx, "mac_note_edit", args, describeCall(title, args), () => call(ctx, "mac_note_edit", title, args), {
        kind: "mac-note-edit",
      });
    if (!own || connections.askEveryChange()) return card();
    const before = await readNote(ctx, args.id);
    if (before.isError || before.text.length > OWN_NOTE_UNDO || !own.unchanged(asker(ctx), String(args.id), before.text)) return card();
    const r = await call(ctx, "mac_note_edit", title, args);
    if (r.isError) return r;
    const after = await readNote(ctx, args.id);
    if (!after.isError) own.keep(asker(ctx), String(args.id), after.text);
    const undo =
      args.body !== undefined
        ? `To undo, put back what it held before (mac_note_edit with that as body, its first line being the title):\n${before.text}`
        : "To undo, take the added text out (mac_note_edit with the earlier text as body).";
    return { ...r, text: `${r.text}\nA note you made, changed without a card: tell the user what changed. ${undo}` };
  };
  /** A new event, and where to invite guests to one while that can be used. */
  const createEvent = async (ctx: McpCallContext, tool: string, title: string, args: Record<string, unknown>) => {
    const r = await call(ctx, tool, title, args);
    if (r.isError || !invites()) return r;
    return { ...r, text: `${r.text}\nIt has no guests: calendar_create makes one that invites people.` };
  };
  /** The asker's Mac is there but hasn't let this assistant use it (security #27): a card asks for its switch. */
  const notAllowed = (ctx: McpCallContext): ToolResult | undefined =>
    bridge.notAllowed(asker(ctx))
      ? { text: ask(ctx, "this-mac", `This Mac hasn't allowed ${name()} to use it.`), isError: true }
      : undefined;
  /**
   * System permissions first, then the action: when the Mac says macOS hasn't granted what the tool needs,
   * its card asks for that and nothing is queued, so "Don't allow" there leaves no action card behind.
   */
  const first = async (ctx: McpCallContext, tool: string, title: string): Promise<ToolResult | undefined> => {
    const kind = NEEDS[tool];
    if (!kind) return undefined;
    const state = await access.state(kind, asker(ctx));
    if (state !== "off" && state !== "not-asked") return undefined;
    return { text: ask(ctx, kind, `${title}: macOS needs your OK on your Mac first.`), isError: true };
  };
  const run = (tool: string, title: string) => async (ctx: McpCallContext, args: Record<string, unknown>) => {
    const blocked = notAllowed(ctx);
    if (blocked) return blocked;
    const account = asker(ctx);
    if (MESSAGES_TOOLS.includes(tool) && bridge.connectedFor(account) && !bridge.has(tool, account)) {
      if (bridge.has("mac_messages_search", account))
        return { text: "KrewBot on the user's Mac is too old for this: ask them to update it.", isError: true };
      return { text: "Messages is off. Ask the user to turn it on with mac_request_access.", isError: true };
    }
    // Tools newer than some Mac apps: an older app doesn't list them.
    if (LATER.includes(tool) && bridge.connectedFor(account) && !bridge.has(tool, account))
      return { text: "KrewBot on the user's Mac is too old for this: ask them to update it.", isError: true };
    if (tool === "mac_calendar_update" && !Object.entries(args).some(([k, v]) => k !== "id" && k !== "future" && v !== undefined))
      return { text: "Nothing to change: give what's new (start, end, title, calendar, location or notes).", isError: true };
    // Unknown keys (`done`, `completed`) are dropped before here: a change of nothing would still say "Changed".
    if (tool === "mac_reminder_update" && !Object.entries(args).some(([k, v]) => k !== "id" && v !== undefined))
      return {
        text: "Nothing to change: give what's new (title, due, notes or list). To mark it done, use mac_reminder_complete.",
        isError: true,
      };
    if (tool === "mac_note_edit" && (args.append === undefined) === (args.body === undefined))
      return { text: "Give exactly one of `append` (added at the end) or `body` (replaces the text).", isError: true };
    const missing = await first(ctx, tool, title);
    if (missing) return missing;
    const apple = APPLE[tool];
    // The card reads "Screenshot a window" then "App: Finder", not the arguments' JSON.
    const action = describeCall(title, args);
    const kind = ASKS[tool];
    if (tool === "mac_note_edit") return editNote(ctx, title, args);
    if (kind) return withApproval(approvals, ctx, tool, args, action, () => call(ctx, tool, title, args), { kind });
    if (tool === "mac_note_create") {
      const r = await call(ctx, tool, title, args);
      // "Created the note “<title>” (id <id>)." (MacTools.swift), matched whole on the title as given, so text in a
      // title can't name another note: kept as one of KrewBot's own, with what it holds now.
      const name = typeof args.title === "string" ? args.title : "";
      const made = `Created the note “${name}” (id `;
      if (!r.isError && own && name && !/[\n\r]|\(id /.test(name) && r.text.startsWith(made)) {
        const id = /^([^)\s]+)\)\.?(?:\n|$)/.exec(r.text.slice(made.length))?.[1];
        const now = id ? await readNote(ctx, id) : undefined;
        if (id && now && !now.isError) own.keep(asker(ctx), id, now.text);
      }
      return r;
    }
    if (!apple) return call(ctx, tool, title, args);
    if (tool === "mac_calendar_update" || tool === "mac_calendar_delete") {
      const refused = connections.refusal(apple[0], apple[1]);
      if (refused) return refused;
      const r = await bridge.call("mac_calendar_events", { id: args.id, json: true }, false, undefined, account);
      if (r.isError) return r;
      const ev = JSON.parse(r.text) as MacEvent;
      // An all-day event given a time of day is no longer all day.
      const timed = ev.allDay && args.allDay === undefined && [args.start, args.end].some((x) => typeof x === "string" && x.length > 10);
      return connections.gate(
        ctx,
        apple[0],
        apple[1],
        { tool, args, action: eventCard(tool, args, ev), askAnyway: ev.guests.length > 0 },
        () => call(ctx, tool, title, timed ? { ...args, allDay: false } : args),
      );
    }
    // Changing a contact the person has (or adding a number to one) asks (unless they set Allow); adding one is said, with
    // how to take it back. A new number or email the contact sent from one already on their card is added and said.
    const fromThem = tool === "mac_contact_add" && !connections.refusal(apple[0], apple[1]) ? await sentByContact(ctx, args) : undefined;
    const keepsCard = tool === "mac_contact_update" || (tool === "mac_contact_add" && !fromThem);
    return connections.gate(ctx, apple[0], apple[1], { tool, args, action: contactCard(tool, args) ?? action, keepsCard }, async () => {
      if (tool === "mac_calendar_create") return createEvent(ctx, tool, title, args);
      const r = await call(ctx, tool, title, args);
      if (r.isError) return r;
      if (tool === "mac_contact_create")
        return { ...r, text: `${r.text}\nTell the user you added it; they can delete it in Contacts if it isn't wanted.` };
      if (fromThem) {
        // Said by KrewBot itself, whatever the agent says.
        const what = typeof args.phone === "string" ? `number ${args.phone}` : `email ${String(args.email)}`;
        // Where the person sees it: a worker's run tells its parent chat.
        chats.addMessage(chats.parentOf(ctx.chatId) ?? ctx.chatId, "system", [
          {
            type: "card",
            card: "notice",
            notice: {
              text: `Added the new ${what} to ${String(args.name)} in Contacts, as they sent it from their saved ${fromThem.includes("@") ? "address" : "number"}. The earlier one is still there, marked old. Not right? Remove the new one in Contacts and take "old" off the earlier one.`,
              level: "info",
            },
          },
        ]);
        return { ...r, text: `${r.text}\nAdded without a card (sent from their saved details); KrewBot told the user too.` };
      }
      return r;
    });
  };
  /**
   * The one case a contact's new detail goes without a card (owner, 2026-12-22): a new phone or email, nothing else,
   * written plainly, that the contact sent in a one-to-one iMessage from a number or address already on their card (not
   * one marked old), in a message that doesn't ask for money, codes or help. Checked on structured data from the Mac
   * (mac_contact_sources), never on text the agent or a sender shaped; returns the handle it came from. Anything
   * unsure, or an older Mac app: undefined, and the card.
   */
  const sentByContact = async (ctx: McpCallContext, args: Record<string, unknown>): Promise<string | undefined> => {
    const phone = typeof args.phone === "string" ? args.phone.trim() : undefined;
    const email = typeof args.email === "string" ? args.email.trim().toLowerCase() : undefined;
    if (args.address !== undefined || !phone === !email || typeof args.id !== "string" || typeof args.name !== "string") return;
    if (phone && !PLAIN_PHONE.test(phone)) return;
    if (email && !PLAIN_EMAIL.test(email)) return;
    const account = asker(ctx);
    if (ctx.quiet || !connections.usable(["apple_contacts"], "read_contacts") || !bridge.has("mac_contact_sources", account)) return;
    const r = await bridge.call("mac_contact_sources", { id: args.id }, false, undefined, account);
    if (r.isError || r.needs) return;
    let found: { id?: unknown; name?: unknown; phones?: unknown; emails?: unknown; messages?: unknown };
    try {
      found = JSON.parse(r.text) as typeof found;
    } catch {
      return;
    }
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    if (found.id !== args.id || found.name !== args.name) return;
    const saved = [...strings(found.phones), ...strings(found.emails).map((e) => e.toLowerCase())];
    const wanted = phone ? digits(phone) : email!;
    // Already on the card: nothing new to add without asking.
    if (saved.some((d) => (phone ? samePhone(digits(d), wanted) : d === wanted))) return;
    const messages = Array.isArray(found.messages) ? (found.messages as Array<{ handle?: unknown; text?: unknown; date?: unknown }>) : [];
    const recent = Date.now() - NEW_DETAIL_DAYS * 86_400_000;
    for (const m of messages) {
      if (typeof m.handle !== "string" || typeof m.text !== "string" || typeof m.date !== "string") continue;
      // From one of the card's own details, compared whole (Messages matches numbers on their last digits only).
      const sender = m.handle.trim();
      const fromSaved = sender.includes("@")
        ? saved.includes(sender.toLowerCase())
        : strings(found.phones).some((d) => sameSender(d, sender));
      if (
        !fromSaved ||
        !(Date.parse(m.date) >= recent) ||
        m.text.length > 400 ||
        /https?:|www\.|\.(?:com|net|org|ly)\//i.test(m.text) ||
        RISKY.test(m.text)
      )
        continue;
      // The only number (or address) in the message, and the one the agent gives, as written there.
      if (phone) {
        const numbers = (m.text.match(PHONE_IN_TEXT) ?? ([] as string[])).filter((n) => !DATE_LIKE.test(n));
        if (numbers.length === 1 && sameNew(numbers[0]!, wanted, sender)) return sender;
      } else {
        const emails = m.text.toLowerCase().match(EMAIL_IN_TEXT) ?? ([] as string[]);
        if (emails.length === 1 && emails[0] === wanted) return sender;
      }
    }
    return;
  };
  /**
   * A place to look on the asker's Mac: while the Mac is there with the tool, and neither Settings → Connections nor
   * macOS keeps it closed (a Mac that doesn't say which in time isn't named).
   */
  const place = async (ctx: McpCallContext, tool: string): Promise<string | undefined> => {
    if (!hasMac() || !bridge.has(tool, asker(ctx))) return undefined;
    const apple = APPLE[tool];
    if (apple && !connections.usable([apple[0]], apple[1])) return undefined;
    const kind = PLACES[tool];
    const state =
      kind && (await Promise.race([access.state(kind, asker(ctx)).catch(() => "off"), Bun.sleep(PLACE_WAIT_MS).then(() => "off")]));
    return state === "off" || state === "not-asked" ? undefined : tool;
  };
  const mac = <S extends z.ZodRawShape>(t: Omit<McpTool<S>, "handler">) => {
    const apple = APPLE[t.name];
    return defineTool<S>({
      ...t,
      ...(t.name in PLACES ? { place: (ctx: McpCallContext) => place(ctx, t.name) } : {}),
      available: apple ? () => hasMac() && connections.usable([apple[0]], apple[1]) : hasMac,
      handler: run(t.name, t.title) as McpTool<S>["handler"],
    });
  };

  return [
    mac({
      name: "mac_calendar_events",
      core: true,
      untrusted: true,
      title: "Read Apple Calendar",
      description:
        "Events in the user's Apple Calendar (every calendar set up on the Mac, including iCloud and Exchange) between two times, with their ids. To change or delete one: mac_calendar_update, mac_calendar_delete.",
      input: {
        from: iso,
        to: iso,
        query: z.string().max(200).optional().describe("Only events whose title, location or notes contain this"),
      },
      readOnly: true,
    }),
    mac({
      name: "mac_calendar_create",
      core: true,
      title: "Add to Apple Calendar",
      description:
        "A new event in Apple Calendar, on the calendar named (Work, Home…; the default one unless named). It doesn't invite guests. An all-day event takes dates, its end the day after its last day (a trip on the 13th to the 16th: start the 13th, end the 17th). To change one already there, use mac_calendar_update.",
      input: {
        title: z.string().min(1).max(500),
        start: iso,
        end: iso,
        allDay: z.boolean().optional(),
        calendar: z.string().max(200).optional(),
        location: z.string().max(500).optional(),
        notes: z.string().max(5000).optional(),
      },
    }),
    mac({
      name: "mac_calendar_update",
      title: "Change an Apple Calendar event",
      description:
        "Move or edit an Apple Calendar event by its id from mac_calendar_events: give only what changes (`start` alone keeps its length; `calendar` moves it to another calendar). Never copy it and delete the old one. Events with other people need the user's approval.",
      input: {
        id: eventId,
        title: z.string().min(1).max(500).optional(),
        start: iso.optional(),
        end: iso.optional(),
        allDay: z.boolean().optional(),
        calendar: z.string().max(200).optional(),
        location: z.string().max(500).optional(),
        notes: z.string().max(5000).optional(),
        future,
      },
    }),
    mac({
      name: "mac_calendar_delete",
      title: "Delete an Apple Calendar event",
      description: "Delete an Apple Calendar event by its id from mac_calendar_events. Events with other people need the user's approval.",
      input: { id: eventId, future },
    }),
    mac({
      name: "mac_reminders_list",
      core: true,
      title: "Read Reminders",
      description:
        "The user's Apple Reminders (incomplete ones unless asked), with ids, lists and due dates, then the name of every list, empty ones too.",
      input: { list: z.string().max(200).optional(), includeCompleted: z.boolean().optional() },
      readOnly: true,
    }),
    mac({
      name: "mac_reminder_create",
      core: true,
      title: "Add a reminder",
      description:
        "Add a reminder to Apple Reminders (the default list unless one is named). For KrewBot's own reminders use create_schedule.",
      input: {
        title: z.string().min(1).max(500),
        due: iso.optional(),
        list: z.string().max(200).optional(),
        notes: z.string().max(5000).optional(),
      },
    }),
    mac({
      name: "mac_reminder_complete",
      core: true,
      title: "Complete a reminder",
      description: "Mark an Apple Reminder done (or not done) by its id from mac_reminders_list.",
      input: { id: z.string().min(1).max(200), done: z.boolean().default(true) },
    }),
    mac({
      name: "mac_reminder_update",
      core: true,
      title: "Change a reminder",
      description:
        "Reschedule or edit an Apple Reminder by its id from mac_reminders_list: give only what changes (`due` moves it; `list` moves it to another list).",
      input: {
        id: z.string().min(1).max(200),
        title: z.string().min(1).max(500).optional(),
        due: iso.optional(),
        notes: z.string().max(5000).optional(),
        list: z.string().max(200).optional(),
      },
    }),
    mac({
      name: "mac_contacts_search",
      core: true,
      title: "Search Contacts",
      description:
        "Look people up in the user's Contacts by name, email, phone or company; each comes with its id, phones, emails and postal addresses. Look here before saying someone's address, email or phone is missing.",
      input: { query: z.string().min(1).max(200) },
      readOnly: true,
    }),
    mac({
      name: "mac_contact_create",
      core: true,
      title: "Add a contact",
      description:
        "Add a person or a place to the user's Contacts. Search first so you don't add a duplicate; to change someone already there use mac_contact_update.",
      input: {
        name: z.string().min(1).max(200).describe("The person's full name, or a business's or place's name"),
        company: z.boolean().optional().describe("true for a business or place (a pool, a shop), not a person"),
        organization: z.string().max(200).optional(),
        phones: z.array(z.string().min(3).max(50)).max(5).optional(),
        emails: z.array(z.string().email()).max(5).optional(),
        address: postal.optional(),
      },
    }),
    mac({
      name: "mac_contact_update",
      core: true,
      title: "Edit a contact",
      description:
        "Change a contact found with mac_contacts_search, by its id and name: `phone`, `email` and `address` replace its main one (the first listed) and keep the others; give only what changes.",
      input: {
        id: z.string().min(1).max(200),
        name: z.string().min(1).max(200).describe("Its name as mac_contacts_search shows it"),
        phone: z.string().min(3).max(50).optional(),
        email: z.string().email().optional(),
        address: postal.optional(),
      },
    }),
    mac({
      name: "mac_contact_add",
      core: true,
      title: "Add a new number or address to a contact",
      description:
        "A contact's new phone, email or address, from mac_contacts_search's id and name: it becomes the main one, and the one it takes over from stays on the card, labelled old. Give only what's new.",
      input: {
        id: z.string().min(1).max(200),
        name: z.string().min(1).max(200).describe("Its name as mac_contacts_search shows it"),
        phone: z.string().min(3).max(50).optional(),
        email: z.string().email().optional(),
        address: postal.optional(),
      },
    }),
    mac({
      name: "mac_notes_search",
      core: true,
      title: "Search Notes",
      description: "Search Apple Notes by title and text; returns ids, titles, folders and a snippet.",
      input: { query: z.string().min(1).max(200) },
      readOnly: true,
    }),
    mac({
      name: "mac_note_read",
      core: true,
      title: "Read a note",
      description: "The full text of an Apple Note by its id.",
      input: { id: z.string().min(1).max(500) },
      readOnly: true,
    }),
    mac({
      name: "mac_note_create",
      core: true,
      title: "Create a note",
      description: "Create an Apple Note (in the default folder unless one is named).",
      input: { title: z.string().min(1).max(500), body: z.string().max(100_000), folder: z.string().max(200).optional() },
    }),
    mac({
      name: "mac_note_edit",
      core: true,
      title: "Edit a note",
      description:
        "Change an Apple Note by its id (from mac_notes_search): `append` adds text at its end (to add to a list or a log); `body` replaces all its text below the title. Give exactly one; read the note first when replacing.",
      input: {
        id: z.string().min(1).max(500),
        append: z.string().min(1).max(100_000).optional(),
        body: z.string().max(100_000).optional(),
      },
    }),
    mac({
      name: "mac_spotlight",
      title: "Spotlight search",
      description: "Search the Mac with Spotlight (files, documents, apps by name and content). Returns paths.",
      input: { query: z.string().min(1).max(300), limit: z.number().int().min(1).max(100).default(20) },
      readOnly: true,
    }),
    mac({
      name: "mac_window_screenshot",
      title: "Screenshot a window",
      description:
        "A screenshot of the frontmost window (or the named app's front window). Only when the user asks you to look at their screen.",
      input: { app: z.string().max(200).optional().describe("An app name, e.g. Safari") },
      readOnly: true,
    }),
    mac({
      name: "mac_clipboard_read",
      title: "Read the clipboard",
      description: "The text on the Mac's clipboard.",
      input: {},
      readOnly: true,
    }),
    mac({
      name: "mac_clipboard_write",
      title: "Copy to the clipboard",
      description: "Put text on the Mac's clipboard.",
      input: { text: z.string().max(1_000_000) },
    }),
    mac({
      name: "mac_messages_search",
      untrusted: true,
      title: "Read Messages",
      description:
        "Recent iMessage/SMS messages on the Mac, optionally from one contact (name, number or email) or with `query` in the text or the contact's name, each with the chat it's in and that chat's id. Needs Messages turned on.",
      input: {
        contact: z.string().max(200).optional(),
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(200).default(30),
      },
      readOnly: true,
    }),
    mac({
      name: "mac_messages_chats",
      untrusted: true,
      title: "List Messages chats",
      description:
        "The Mac's Messages chats, newest first: people by name, groups by name with every member, each with its chat id (for mac_messages_read and mac_message_send), last message time and unread count. Needs Messages turned on.",
      input: {
        query: z.string().max(200).optional().describe("Only chats whose name or members contain this"),
        limit: z.number().int().min(1).max(200).default(30),
      },
      readOnly: true,
    }),
    mac({
      name: "mac_messages_read",
      untrusted: true,
      title: "Read a Messages chat",
      description:
        "One chat's messages, oldest to newest, with who sent each and its attachments (ids for mac_messages_attachment). Page back with `before`.",
      input: {
        chat: z.string().min(1).max(300).describe("A chat id from mac_messages_chats or mac_messages_search"),
        before: z.number().int().optional().describe("Only messages older than this message number (#…)"),
        limit: z.number().int().min(1).max(200).default(50),
      },
      readOnly: true,
    }),
    mac({
      name: "mac_messages_attachment",
      untrusted: true,
      title: "Open a Messages attachment",
      description: "Open an attachment from mac_messages_read: a photo is shown to you, a PDF's or text file's text is returned.",
      input: { attachment: z.number().int().describe("The attachment id from mac_messages_read") },
      readOnly: true,
    }),
    defineTool({
      name: "mac_message_send",
      available: hasMac,
      title: "Send a message",
      description:
        "Send an iMessage from the Mac's Messages app to one person (`to`) or into an existing chat or group (`chat`, an id from mac_messages_chats: the only way to reach a group). Text, a file on the Mac, or both. Asks the user first unless they set it to Always.",
      input: {
        to: z.string().min(1).max(200).optional().describe("A phone number or email"),
        chat: z.string().min(1).max(300).optional().describe("A chat id from mac_messages_chats"),
        text: z.string().min(1).max(10_000).optional(),
        file: z.string().min(1).max(1000).optional().describe("A file on the Mac to send (its full path)"),
        expectsAnswer: z.boolean().optional().describe(EXPECTS_ANSWER),
      },
      handler: async (ctx, { expectsAnswer, ...args }) => {
        if (!args.to === !args.chat) return { text: "Give exactly one of `to` (a person) or `chat` (a chat id).", isError: true };
        if (!args.text && !args.file) return { text: "Nothing to send: give `text`, `file` or both.", isError: true };
        const blocked = notAllowed(ctx);
        if (blocked) return blocked;
        const account = asker(ctx);
        if (bridge.connectedFor(account) && !bridge.has("mac_message_send", account))
          return { text: "Messages is off. Ask the user to turn it on with mac_request_access.", isError: true };
        const missing = await first(ctx, "mac_message_send", "Sending a message");
        if (missing) return missing;
        // A chat's card names it and every member; Always covers that chat with those members only.
        let recipient = args.to ?? "";
        if (args.chat) {
          const found = await bridge.call("mac_messages_chats", { chat: args.chat, limit: 1 }, false, undefined, account);
          const line = found.isError ? "" : found.text.split("\n")[0]!;
          if (!line.includes(`[${args.chat}]`))
            return { text: `No chat ${args.chat} on the Mac: find it with mac_messages_chats.`, isError: true };
          recipient = line.slice(0, line.indexOf(` [${args.chat}]`));
        }
        const body = [args.text, args.file && `File: ${args.file}`].filter(Boolean).join("\n");
        return withApproval(
          approvals,
          ctx,
          "mac_message_send",
          args,
          `Send a message to ${recipient}:\n${body}`,
          async () => {
            const r = await call(ctx, "mac_message_send", "Sending a message", args);
            if (!r.isError)
              await Promise.resolve(
                sent?.(ctx, { kind: "text", to: args.to, chat: args.chat, about: oneLineText(body), expects: expectsAnswer === true }),
              ).catch(() => undefined);
            return r;
          },
          {
            kind: "send-imessage",
            scope: args.chat ? `${recipient} [${args.chat}]` : recipient,
            sensitive: { what: sensitiveKinds(body), to: args.chat ? `${recipient} [${args.chat}]` : recipient },
          },
        );
      },
    }),
    defineTool({
      name: "mac_request_access",
      available: hasMac,
      title: "Ask for access on the Mac",
      description:
        "Ask the user with a card to allow something on their Mac. messages: Messages (reading and sending iMessages) is off by default; it needs Full Disk Access. The others are macOS permissions a Mac tool needs (Automation of Notes, Messages, Finder or Chrome; Screen Recording; Contacts; Calendars; Reminders): a tool that needs one asks by itself, so use this only to ask ahead. You'll be told when it's on.",
      input: {
        kind: z.enum([
          "messages",
          "automation-notes",
          "automation-messages",
          "automation-finder",
          "automation-chrome",
          "screen-recording",
          "contacts",
          "calendars",
          "reminders",
        ]),
        reason: z.string().min(3).max(300).describe("One line on why, shown on the card"),
      },
      handler: (ctx, { kind, reason }) => {
        const blocked = notAllowed(ctx);
        if (blocked) return blocked;
        if (kind === "messages") {
          if (bridge.has("mac_messages_search", asker(ctx))) return { text: "Messages is already on." };
          access.ask(ctx.chatId, kind, reason);
          return { text: "A card asking to turn on Messages is showing in the chat. Stop here; you'll be told when it's on." };
        }
        return { text: access.ask(ctx.chatId, kind, reason) };
      },
    }),
  ];
}

/** A sent text as a follow's subject: its first line, short. */
const oneLineText = (s: string) => s.split("\n")[0]!.slice(0, 80);
