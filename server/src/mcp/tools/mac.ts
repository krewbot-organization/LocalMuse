import { z } from "zod";
import type { Approvals } from "../../approvals/approvals.ts";
import { describeCall } from "../../apps/describe-call.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Connections } from "../../connections/connections.ts";
import type { MacAccess } from "../../mac/mac-access.ts";
import type { MacBridge } from "../../mac/mac-bridge.ts";
import type { ConnectionId, MacAccessKind } from "../../protocol/models.ts";
import { withApproval } from "../approval.ts";
import { sensitiveKinds } from "../../telemetry/mask.ts";
import { withSeconds } from "../../schedules/recurrence.ts";
import { defineTool, type McpCallContext, type McpTool, type ToolResult } from "../endpoint.ts";

const iso = z.string().max(40).describe("ISO 8601 date-time, e.g. 2026-11-07T15:00:00-05:00");

/** The call's times as every Mac app version reads them: one copied from another tool may have no seconds. */
function times(args: Record<string, unknown>): Record<string, unknown> {
  const out = { ...args };
  for (const k of ["from", "to", "start", "end", "due"]) if (typeof out[k] === "string") out[k] = withSeconds(out[k]);
  return out;
}

/** Tools that do something on the Mac (rather than read). */
const CHANGES = new Set([
  "mac_calendar_create",
  "mac_reminder_create",
  "mac_reminder_complete",
  "mac_note_create",
  "mac_clipboard_write",
  "mac_message_send",
  "mac_contact_create",
  "mac_contact_update",
]);

/** Tools that could show the screen, the clipboard or what any file holds: a card first, with Always (kinds.ts). */
const ASKS: Record<string, string> = {
  mac_window_screenshot: "mac-screenshot",
  mac_clipboard_read: "mac-clipboard",
  mac_spotlight: "mac-spotlight",
};

/** The Apple apps' tools and what each needs in Settings → Connections. */
const APPLE: Record<string, [ConnectionId, string]> = {
  mac_calendar_events: ["apple_calendar", "read_events"],
  mac_calendar_create: ["apple_calendar", "create_events"],
  mac_reminders_list: ["apple_reminders", "read_reminders"],
  mac_reminder_create: ["apple_reminders", "change_reminders"],
  mac_reminder_complete: ["apple_reminders", "change_reminders"],
  mac_contacts_search: ["apple_contacts", "read_contacts"],
  mac_contact_create: ["apple_contacts", "change_contacts"],
  mac_contact_update: ["apple_contacts", "change_contacts"],
};

/** The macOS permission each tool needs, checked before its approval card (decisions of 2026-11-15). */
const NEEDS: Record<string, MacAccessKind> = {
  mac_calendar_events: "calendars",
  mac_calendar_create: "calendars",
  mac_reminders_list: "reminders",
  mac_reminder_create: "reminders",
  mac_reminder_complete: "reminders",
  mac_contacts_search: "contacts",
  mac_window_screenshot: "screen-recording",
  mac_contact_create: "contacts",
  mac_contact_update: "contacts",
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
    a.address && `${tool === "mac_contact_update" ? "address → " : ""}${oneLine(a.address)}`,
  ].filter(Boolean);
  if (tool === "mac_contact_create") return `Add contact “${a.name}”: ${details.join(" · ")}`;
  if (tool === "mac_contact_update") return `Edit contact “${a.name}” (id ${a.id}): ${details.join(" · ")}`;
  return undefined;
}

/** Messages is on when the Mac lists these: every Mac app version has them (the chat tools came later). */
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
) {
  /** Whose Mac: the one on the asker's Apple account, never anyone else's (security #15). */
  const asker = (ctx: McpCallContext) => chats.askerOf(ctx.chatId);
  /**
   * Runs it on the asker's Mac, saying which Mac it ran on; one that needs a permission macOS hasn't granted asks
   * with a card and stops (design §13).
   */
  const call = async (ctx: McpCallContext, tool: string, title: string, args: Record<string, unknown>) => {
    const account = asker(ctx);
    const r = await bridge.call(tool, times(args), CHANGES.has(tool), undefined, account);
    // `needs` kept: an approved call that stopped here stays approved (withApproval).
    if (r.needs)
      return { text: access.ask(ctx.chatId, r.needs, `${title}: macOS needs your OK on your Mac first.`), isError: true, needs: r.needs };
    const mac = bridge.nameOf(account);
    return mac ? { ...r, text: `${r.text}\n(Ran on ${mac}.)` } : r;
  };
  /** The asker's Mac is there but hasn't let this assistant use it (security #27): a card asks for its switch. */
  const notAllowed = (ctx: McpCallContext): ToolResult | undefined =>
    bridge.notAllowed(asker(ctx))
      ? { text: access.ask(ctx.chatId, "this-mac", `This Mac hasn't allowed ${name()} to use it.`), isError: true }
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
    return { text: access.ask(ctx.chatId, kind, `${title}: macOS needs your OK on your Mac first.`), isError: true };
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
    const missing = await first(ctx, tool, title);
    if (missing) return missing;
    const apple = APPLE[tool];
    // The card reads "Screenshot a window" then "App: Finder", not the arguments' JSON.
    const action = describeCall(title, args);
    const kind = ASKS[tool];
    if (kind) return withApproval(approvals, ctx, tool, args, action, () => call(ctx, tool, title, args), { kind });
    if (!apple) return call(ctx, tool, title, args);
    return connections.gate(ctx, apple[0], apple[1], { tool, args, action: contactCard(tool, args) ?? action }, () =>
      call(ctx, tool, title, args),
    );
  };
  const mac = <S extends z.ZodRawShape>(t: Omit<McpTool<S>, "handler">) => {
    const apple = APPLE[t.name];
    return defineTool<S>({
      ...t,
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
        "Events in the user's Apple Calendar (every calendar set up on the Mac, including iCloud and Exchange) between two times.",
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
      description: "Add an event with no guests to Apple Calendar (the default calendar unless one is named).",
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
      name: "mac_reminders_list",
      core: true,
      title: "Read Reminders",
      description: "The user's Apple Reminders (incomplete ones unless asked), with ids, lists and due dates.",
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
      name: "mac_contacts_search",
      core: true,
      title: "Search Contacts",
      description:
        "Look people up in the user's Contacts by name, email, phone or company; each comes with its id, phones, emails and postal addresses.",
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
        "Recent iMessage/SMS messages on the Mac, optionally from one contact (name, number or email) or containing some text, each with the chat it's in and that chat's id. Needs Messages turned on.",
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
      },
      handler: async (ctx, args) => {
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
          () => call(ctx, "mac_message_send", "Sending a message", args),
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
