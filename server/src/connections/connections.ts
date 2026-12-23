// The built-in connections (design §10, §13; Settings → Connections): the Apple apps on the Mac and mail
// accounts (IMAP, with CalDAV calendars). Gmail, Google Calendar/Drive and Outlook come through Composio. Each lists what it lets
// the assistant do; the user picks Allow, Ask or Deny per item and the tools check it here before acting.
// Choices live in settings.json (`connections`); which accounts are in which connection lives with the
// accounts.
import type { Approvals } from "../approvals/approvals.ts";
import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { withApproval } from "../mcp/approval.ts";
import type { McpCallContext, ToolResult } from "../mcp/endpoint.ts";
import {
  type Account,
  CONNECTION_IDS,
  type Connection,
  type ConnectionId,
  type ConnectionPermission,
  type PermissionValue,
} from "../protocol/models.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import { sensitiveKinds } from "../telemetry/mask.ts";

/** Why Always isn't recommended for what speaks for the user to other people (decisions of 2026-11-15). */
export const MESSAGES = "Not recommended: messages would go out in your name with no check, including ones written while you're away.";

const ALL: PermissionValue[] = ["allow", "ask", "deny"];

interface Capability {
  id: string;
  title: string;
  kind: "read" | "write";
  default: PermissionValue;
  choices?: PermissionValue[];
  note?: string;
  /** Always (allow) is possible but not recommended: why (decisions of 2026-11-15). */
  warning?: string;
}

const MAIL: Capability[] = [
  { id: "read_email", title: "Search and read emails", kind: "read", default: "allow" },
  { id: "drafts", title: "Create drafts", kind: "write", default: "allow" },
  // Allow by default (owner, 2026-12-22: small changes that can be undone need no card); moving to the trash or junk
  // still asks unless the person set this to Allow themselves.
  {
    id: "organize",
    title: "Archive, move, delete and flag emails",
    kind: "write",
    default: "allow",
    note: "Allow: moving to the trash or junk still asks.",
  },
  {
    id: "send",
    title: "Send emails",
    kind: "write",
    default: "ask",
    warning: MESSAGES,
  },
];
const CALENDAR: Capability[] = [
  { id: "read_events", title: "Read events", kind: "read", default: "allow" },
  {
    id: "create_events",
    title: "Create events",
    kind: "write",
    default: "allow",
    note: "Always: inviting other people still asks.",
  },
  {
    id: "change_events",
    title: "Move and cancel events, answer invites",
    kind: "write",
    default: "allow",
    note: "Deleting an event KrewBot didn't make asks unless you choose Allow here. Always: events with other people, and answers to invites, still ask.",
  },
];
interface Definition {
  name: string;
  group: Connection["group"];
  summary: string;
  capabilities: Capability[];
}

export const CATALOG: Record<ConnectionId, Definition> = {
  apple_calendar: {
    name: "Apple Calendar",
    group: "device",
    summary: "Every calendar set up on the Mac (iCloud, Exchange and others).",
    capabilities: [
      { id: "read_events", title: "Read events", kind: "read", default: "allow" },
      { id: "create_events", title: "Add events", kind: "write", default: "allow", note: "Events without guests." },
      {
        id: "change_events",
        title: "Change and delete events",
        kind: "write",
        default: "allow",
        note: "Deleting an event KrewBot didn't make asks unless you choose Allow here. Always: events with other people still ask.",
      },
    ],
  },
  apple_reminders: {
    name: "Apple Reminders",
    group: "device",
    summary: "Reminders lists on the Mac.",
    capabilities: [
      { id: "read_reminders", title: "Read reminders", kind: "read", default: "allow" },
      { id: "change_reminders", title: "Add, change and complete reminders", kind: "write", default: "allow" },
    ],
  },
  apple_contacts: {
    name: "Apple Contacts",
    group: "device",
    summary: "The contacts on the Mac.",
    capabilities: [
      { id: "read_contacts", title: "Search contacts", kind: "read", default: "allow" },
      // Adding a contact needs no card (owner, 2026-12-22); changing one the person has still asks unless they set Allow.
      {
        id: "change_contacts",
        title: "Add and edit contacts",
        kind: "write",
        default: "allow",
        note: "Allow: changing a contact you have still asks.",
      },
    ],
  },
  imap: {
    name: "iCloud, Yahoo and other mail",
    group: "productivity",
    summary: "Mail over IMAP with an app password, and CalDAV calendars.",
    capabilities: [...MAIL, ...CALENDAR],
  },
};

/** The connection an account's mail or calendar goes through. */
export function connectionOf(_a: Account, _what: "mail" | "calendar"): ConnectionId {
  return "imap";
}

export interface ConnectionsDeps {
  settings: SettingsFile;
  events: EventHub;
  approvals: Approvals;
  /** Every account, of every kind. */
  accounts: () => Account[];
  /** Removes an account entirely, whatever its kind. */
  removeAccount: (id: string) => Promise<void>;
  /** The Apple apps can be used (KrewBot runs on a Mac, or one is connected). */
  macAvailable: () => boolean;
}

/** Capabilities whose Allow lets more through when the person chose it than by default (gate's keepsCard). */
const KEEP_CHOICE = new Set(["organize", "change_contacts", "change_events"]);
/** The small changes "ask before every change" (apps.askEveryChange) brings the card back for. */
const SMALL_CHANGES = new Set(["organize", "change_contacts"]);

export class Connections {
  constructor(private readonly d: ConnectionsDeps) {
    // A card's Always allow on a connection's capability sets its level to Allow (Always), shown here.
    d.approvals.levels.set("connection", (scope) => {
      const [id, capability] = scope.split("/");
      this.setPermission(id as ConnectionId, capability!, "allow");
    });
    // Devices get the whole list whenever anything in it changes.
    d.events.subscribe((e) => {
      // After the event that caused it, so devices see the sequence numbers in order.
      if (e.type === "account.upserted" || e.type === "account.removed") queueMicrotask(() => this.publish());
    });
    d.settings.onChange((next, prev) => {
      if (JSON.stringify(next.connections ?? {}) !== JSON.stringify(prev.connections ?? {})) this.publish();
    });
  }

  list(): Connection[] {
    return CONNECTION_IDS.map((id) => this.get(id));
  }

  get(id: ConnectionId): Connection {
    const def = CATALOG[id];
    const usesAccounts = def.group === "productivity";
    const accounts = usesAccounts ? this.accountsIn(id) : [];
    const available = usesAccounts ? true : this.d.macAvailable();
    return {
      id,
      name: def.name,
      group: def.group,
      summary: def.summary,
      available,
      connected: usesAccounts ? accounts.length > 0 : available && !this.off(id),
      usesAccounts,
      accounts,
      permissions: def.capabilities.map((c): ConnectionPermission => {
        const choices = c.choices ?? ALL;
        return {
          id: c.id,
          title: c.title,
          kind: c.kind,
          value: this.permission(id, c.id),
          choices,
          ...(c.note ? { note: c.note } : {}),
          ...(c.warning ? { warning: c.warning } : {}),
        };
      }),
    };
  }

  /** The accounts in a connection (only accounts-based ones have any). */
  accountsIn(id: ConnectionId): Account[] {
    return this.d.accounts().filter((a) => a.services?.includes(id));
  }

  /** The user's choice for one capability, or its default. */
  permission(id: ConnectionId, capability: string): PermissionValue {
    const cap = CATALOG[id].capabilities.find((c) => c.id === capability);
    if (!cap) return "deny";
    const chosen = this.d.settings.value.connections?.permissions?.[id]?.[capability];
    return chosen && (cap.choices ?? ALL).includes(chosen) ? chosen : cap.default;
  }

  /** Whether the person set this capability's level themselves (Settings or a card's Always), not left its default. */
  /** The person asked to be asked before every change (Settings: apps.askEveryChange). */
  askEveryChange(): boolean {
    return this.d.settings.value.apps?.askEveryChange === true;
  }

  /** The person set this level themselves (kept for KEEP_CHOICE capabilities even when it's the default). */
  chosen(id: ConnectionId, capability: string): boolean {
    return this.d.settings.value.connections?.permissions?.[id]?.[capability] !== undefined;
  }

  /** An Apple app turned off by the user. */
  off(id: ConnectionId): boolean {
    return this.d.settings.value.connections?.off?.includes(id) === true;
  }

  setPermission(id: ConnectionId, capability: string, value: PermissionValue): Connection {
    const cap = CATALOG[id].capabilities.find((c) => c.id === capability);
    if (!cap) throw RpcError.notFound("Permission");
    if (!(cap.choices ?? ALL).includes(value))
      throw RpcError.conflict(`${cap.title} can't be set to ${value} (${(cap.choices ?? ALL).join(", ")})`);
    this.d.settings.update((s) => {
      const c = (s.connections ??= {});
      const all = { ...c.permissions };
      const mine = { ...all[id] };
      // A level some calls only follow when the person chose it (keepsCard) is kept even when it's the default.
      if (value === cap.default && !KEEP_CHOICE.has(capability)) delete mine[capability];
      else mine[capability] = value;
      if (Object.keys(mine).length) all[id] = mine;
      else delete all[id];
      if (Object.keys(all).length) c.permissions = all;
      else delete c.permissions;
    });
    return this.get(id);
  }

  /** Apple apps only: accounts-based connections are joined by signing in. */
  setEnabled(id: ConnectionId, enabled: boolean): Connection {
    if (CATALOG[id].group !== "device") throw RpcError.conflict("Add or remove accounts to connect this");
    this.d.settings.update((s) => {
      const c = (s.connections ??= {});
      const off = new Set(c.off ?? []);
      if (enabled) off.delete(id);
      else off.add(id);
      if (off.size) c.off = [...off];
      else delete c.off;
    });
    return this.get(id);
  }

  async removeAccount(id: ConnectionId, accountId: string): Promise<Connection> {
    const account = this.accountsIn(id).find((a) => a.id === accountId);
    if (!account) throw RpcError.notFound("Account");
    await this.d.removeAccount(accountId);
    return this.get(id);
  }

  async disconnect(id: ConnectionId): Promise<Connection> {
    if (CATALOG[id].group === "device") return this.setEnabled(id, false);
    for (const a of this.accountsIn(id)) await this.removeAccount(id, a.id);
    return this.get(id);
  }

  /** Whether any of these connections leaves a capability usable (tools all of whose uses are denied are hidden). */
  usable(ids: ConnectionId[], capability: string): boolean {
    return ids.some((id) => this.permission(id, capability) !== "deny" && !(CATALOG[id].group === "device" && this.off(id)));
  }

  /**
   * Runs `act` as the user's choice says: deny refuses, ask queues an approval (so does `askAnyway`, for
   * the tools' own rules such as invites), allow runs.
   */
  async gate(
    ctx: McpCallContext,
    id: ConnectionId,
    capability: string,
    call: {
      tool: string;
      args: unknown;
      action: string;
      askAnyway?: boolean;
      account?: string;
      /** Deleting or changing what the person has: asks at the default level; only their own Allow lets it through. */
      keepsCard?: boolean;
    },
    act: () => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const refused = this.refusal(id, capability);
    if (refused) return refused;
    // The person's "ask before every change" covers the small changes that otherwise go without a card, unless they
    // chose a level for this one themselves.
    const strict = this.askEveryChange() && SMALL_CHANGES.has(capability);
    const level = (call.keepsCard || strict) && !this.chosen(id, capability) ? "ask" : this.permission(id, capability);
    // search_everywhere asks nothing: whatever would ask (a card) says so instead.
    if (ctx.quiet && (call.askAnyway || capability === "send" || level === "ask"))
      return { text: "needs the person's OK to read it (a card when asked for directly)", isError: true };
    // A sensitive detail in a mail it sends asks until it has its own Always for those recipients, whatever the level.
    const what = capability === "send" ? sensitiveKinds(JSON.stringify(call.args ?? null)) : [];
    if (what.length) {
      const a = (call.args ?? {}) as { to?: unknown; cc?: unknown };
      const to =
        [a.to, a.cc]
          .flat()
          .filter((x): x is string => typeof x === "string")
          .join(", ") || CATALOG[id].name;
      return withApproval(this.d.approvals, ctx, call.tool, call.args, call.action, act, {
        kind: call.askAnyway ? "invite" : "connection",
        scope: call.askAnyway ? (call.account ?? CATALOG[id].name) : `${id}/${capability}`,
        sensitive: { what, to, allowed: !call.askAnyway && level === "allow" },
      });
    }
    // The tool's own rule asks (events with other people): its own kind, whatever the level, so the card's
    // Always means "invites", not "every write".
    if (call.askAnyway)
      return withApproval(this.d.approvals, ctx, call.tool, call.args, call.action, act, {
        kind: "invite",
        scope: call.account ?? CATALOG[id].name,
      });
    // The card's Always sets this connection's level (approvals.decide), so Settings → Connections shows it.
    if (level === "ask")
      return withApproval(this.d.approvals, ctx, call.tool, call.args, call.action, act, {
        kind: "connection",
        scope: `${id}/${capability}`,
      });
    return act();
  }

  /** The error the agent gets when a capability is denied (or an Apple app is off). */
  refusal(id: ConnectionId, capability: string): ToolResult | undefined {
    const def = CATALOG[id];
    if (def.group === "device" && this.off(id))
      return { text: `${def.name} is turned off (Settings → Connections). Ask the user if you need it.`, isError: true };
    if (this.permission(id, capability) !== "deny") return undefined;
    const title = def.capabilities.find((c) => c.id === capability)?.title ?? capability;
    return {
      text: `The user doesn't allow "${title}" for ${def.name} (Settings → Connections → ${def.name}). Don't try another way; tell the user if it matters.`,
      isError: true,
    };
  }

  private publish() {
    this.d.events.publish({ type: "connections.changed", connections: this.list() });
  }
}
