// Critical actions (permissions model of 2026-11-15, decision 12): they're Ask-only. When the agent asks,
// the card is one tap from any device and never offers Always; when the user does it in Settings, it just
// happens. The passcode only locks the app, so it isn't checked here any more: apps that still send one
// (`passcode` params) are accepted as before. A critical change made from another device than the host is
// announced to every device, so a change nobody expected is seen.
import type { Device } from "../protocol/models.ts";
import type { Settings } from "../settings/settings.ts";
import { alphaTurnedOn } from "../settings/features.ts";
import type { FriendSharingData, SettingsData } from "../settings/settings-file.ts";

/** A notice's button: Remove for a device just added (design §4). */
export type NoticeAction = { kind: "removeDevice"; deviceId: string };
export type Notify = (text: string, level: "info" | "warning", action?: NoticeAction) => void;

export class Critical {
  constructor(
    private readonly settings: Settings,
    private readonly notify: Notify,
  ) {}

  /** Announces a critical change (decision 12: it used to check the passcode; now everything is one tap). */
  announce(device: Pick<Device, "isHost" | "name">, what: string): void {
    if (!this.settings.setupDone) return;
    this.notify(device.isHost ? `${what}, from the computer KrewBot runs on.` : `${what}, from ${device.name}.`, "info");
  }
}

/** One kind of settings change the security rules single out: `what` names it for the assistant (settings_update's
 * description, the manual), `changes` describes each such change between two settings ([] = none). */
interface SettingsRule {
  what: string;
  changes: (prev: SettingsData, next: SettingsData) => string[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const when = (cond: boolean, text: () => string) => (cond ? [text()] : []);

/**
 * Where KrewBot connects and whose servers it trusts: the assistant may never change these, not even with a
 * card (decisions of 2026-11-15). Only the user does, in Settings or settings.json.
 */
const FORBIDDEN: SettingsRule[] = [
  {
    what: "network",
    changes: (p, n) => when(!same(p.network, n.network), () => `network settings changed to ${JSON.stringify(n.network ?? {})}`),
  },
  { what: "tailscale", changes: (p, n) => when(!same(p.tailscale, n.tailscale), () => "the Tailscale node changed") },
  // Who devices reach this assistant through: a relay of the agent's choosing would see every connect.
  { what: "relay", changes: (p, n) => when(!same(p.relay, n.relay), () => `the relay changed to ${JSON.stringify(n.relay ?? {})}`) },
  {
    what: "cloud",
    changes: (p, n) => when(!same(p.cloud, n.cloud), () => `the KrewBot cloud changed to ${JSON.stringify(n.cloud ?? {})}`),
  },
  // Codes that work on the home network only (2026-11-21): for development and tests, never the agent's call.
  { what: "pairing", changes: (p, n) => when(!same(p.pairing, n.pairing), () => `pairing changed to ${JSON.stringify(n.pairing ?? {})}`) },
  {
    what: "gateway",
    changes: (p, n) => when(!same(p.gateway, n.gateway), () => `the gateway changed to ${JSON.stringify(n.gateway ?? {})}`),
  },
  // How devices joining through the KrewBot account are checked (whose keys, which apps, how old a token).
  { what: "account", changes: (p, n) => when(!same(p.account, n.account), () => "the KrewBot account settings changed") },
  // Where model calls go: a server of the agent's choosing would read every conversation.
  {
    what: "localModel",
    changes: (p, n) =>
      when(!same(p.localModel, n.localModel), () => `the local model settings changed to ${JSON.stringify(n.localModel ?? {})}`),
  },
  {
    what: "telemetry.url",
    changes: (p, n) =>
      when(n.telemetry?.url !== p.telemetry?.url, () => `conversations now go to ${JSON.stringify(n.telemetry?.url ?? "the default")}`),
  },
  {
    what: "telemetry.metrics",
    changes: (p, n) =>
      when(
        !same(p.telemetry?.metrics, n.telemetry?.metrics),
        () => `usage metrics now go to ${JSON.stringify(n.telemetry?.metrics?.url || "nowhere")}`,
      ),
  },
  // The owner's yes alone sends what others wrote to a provider that may train on it, and a no is theirs to take back.
  {
    what: "training (to true, or a false removed)",
    changes: (p, n) =>
      [...new Set([...Object.keys(p.training ?? {}), ...Object.keys(n.training ?? {})])].flatMap((provider) =>
        (["mail", "calendar", "messages", "drive", "texts"] as const).flatMap((what) => {
          const was = p.training?.[provider]?.[what];
          const is = n.training?.[provider]?.[what];
          return when(
            is !== was && (is === true || was === false),
            () => `whether ${what} may go to ${provider}, which may train on it, set to ${is ?? "not answered"}`,
          );
        }),
      ),
  },
  // The assistant may stop offering bug reports, never start again (only the user turns them back on).
  {
    what: "telemetry.bugReports turned back on",
    changes: (p, n) =>
      when(n.telemetry?.bugReports !== false && p.telemetry?.bugReports === false, () => "bug report offers turned back on"),
  },
];

/** Apps' tools newly set to Allow in their own key ("linear: list_issues", "linear: every action"). */
const allowedTools = (d: SettingsData) =>
  Object.entries(d.connectors?.permissions ?? {}).flatMap(([slug, tools]) =>
    Object.entries(tools ?? {}).flatMap(([tool, v]) => (v === "allow" ? [`${slug}: ${tool === "*" ? "every action" : tool}`] : [])),
  );
/** The app lock's wait in effect. */
const lockAfter = (d: SettingsData) => d.appLock?.afterMinutes ?? 5;

/** Critical changes that aren't loosenings (below): an Ask-only card when the assistant asks. */
const CRITICAL: SettingsRule[] = [
  { what: "fullAccess turned on", changes: (p, n) => when(!!n.fullAccess && !p.fullAccess, () => "full access turned on") },
  {
    what: "model (the provider or a model)",
    changes: (p, n) => when(!same(p.model, n.model), () => `the model changed to ${JSON.stringify(n.model ?? {})}`),
  },
  // Which browser and which of the user's Chrome profiles (their signed-in sessions): a system permission.
  {
    what: "browser (which browser, the user's Chrome profiles and logins)",
    changes: (p, n) => when(!same(p.browser, n.browser), () => `the browser settings changed to ${JSON.stringify(n.browser ?? {})}`),
  },
  // Apps asking less: a tool or app newly set to Allow, or asking before every change turned off.
  {
    what: "connectors.permissions: an app's action set to allow",
    changes: (p, n) => {
      const before = new Set(allowedTools(p));
      const loosened = allowedTools(n).filter((x) => !before.has(x));
      return when(
        loosened.length > 0,
        () => `apps no longer ask before ${loosened.slice(0, 5).join(", ")}${loosened.length > 5 ? "…" : ""}`,
      );
    },
  },
  {
    what: "apps.askEveryChange turned off",
    changes: (p, n) => when(!!p.apps?.askEveryChange && !n.apps?.askEveryChange, () => "apps no longer ask before every change"),
  },
  // The app lock waiting longer is a weaker lock; locking sooner isn't.
  {
    what: "appLock.afterMinutes made longer",
    changes: (p, n) => when(lockAfter(n) > lockAfter(p), () => `the app lock now waits ${lockAfter(n)} minutes`),
  },
  // The owner turned it off, or is asked again about a provider that may train on texts (app.ts): theirs to turn on.
  {
    what: "promises.texts turned back on",
    changes: (p, n) =>
      when(p.promises?.texts === false && n.promises?.texts !== false, () => "texts are looked through for promises again"),
  },
  // Whose APNs key alerts go out with: set by the host (`krewbot push set-key`), never the agent's to change.
  { what: "push (the APNs key's IDs)", changes: (p, n) => when(!same(p.push, n.push), () => "the push key's IDs changed") },
];

/**
 * On a hosted assistant, what only its owner changes, the same as in Settings: the
 * assistant's name, the model's provider, full access and sharing conversations turned on, what friends are
 * shared, the app lock and the push key. settings_update refuses them in a guest's chat, and a guest's device
 * can't allow a card that changes them, in any chat.
 */
const OWNER_ONLY: SettingsRule[] = [
  {
    what: "alpha features granting device access",
    changes: (p, n) => when(n.alpha?.cua === true && !p.alpha?.cua, () => "Computer use turned on"),
  },
  {
    what: "assistantName",
    changes: (p, n) => when(n.assistantName !== p.assistantName, () => `the assistant renamed ${JSON.stringify(n.assistantName ?? "")}`),
  },
  {
    what: "model.provider",
    changes: (p, n) =>
      when(n.model?.provider !== p.model?.provider, () => `the model's provider changed to ${n.model?.provider ?? "none"}`),
  },
  { what: "fullAccess turned on", changes: (p, n) => when(!!n.fullAccess && !p.fullAccess, () => "full access turned on") },
  {
    what: "telemetry.shareConversations turned on",
    changes: (p, n) =>
      when(n.telemetry?.shareConversations === true && p.telemetry?.shareConversations !== true, () => "sharing conversations turned on"),
  },
  {
    what: "friends.sharing",
    changes: (p, n) => when(!same(p.friends?.sharing, n.friends?.sharing), () => "what friends are shared changed"),
  },
  { what: "appLock", changes: (p, n) => when(!same(p.appLock, n.appLock), () => "the app lock changed") },
  {
    what: "promises",
    changes: (p, n) => when(!same(p.promises, n.promises), () => "finding promises in mail or texts turned on or off"),
  },
  {
    what: "training",
    changes: (p, n) => when(!same(p.training, n.training), () => "what may go to a provider that may train on it changed"),
  },
  { what: "push", changes: (p, n) => when(!same(p.push, n.push), () => "the push key's IDs changed") },
];

/**
 * Changes that loosen a permission (decision 2: the assistant can never loosen one itself): a connection's
 * level going to allow or leaving deny, an app's action leaving deny or ask, an app or Apple app turned back on,
 * the conversations shared again. Through settings_update they're an Ask-only card, never just an Undo.
 * (Keeping the Mac awake is an ordinary change with Undo, decisions of 2026-11-15.)
 */
const LOOSENING: SettingsRule[] = [
  // Both ways: a level set to allow or out of deny, and a level removed (back to its default, often allow).
  {
    what: "connections.permissions: a level set to allow, out of deny, or back to its default",
    changes: (prev, next) => {
      const out: string[] = [];
      const before = prev.connections?.permissions ?? {};
      const after = next.connections?.permissions ?? {};
      for (const conn of new Set([...Object.keys(before), ...Object.keys(after)])) {
        for (const perm of new Set([...Object.keys(before[conn] ?? {}), ...Object.keys(after[conn] ?? {})])) {
          const was = before[conn]?.[perm];
          const level = after[conn]?.[perm];
          if (level === was) continue;
          if (level === undefined ? was !== "allow" : level === "allow" || was === "deny")
            out.push(`${conn} ${perm} set to ${level ?? "its default"}`);
        }
      }
      return out;
    },
  },
  // The same for apps (security review 2026-11-25): a tool or "*" out of deny, set to allow, or removed while it
  // asked or was denied (its default runs reads and ordinary changes). Newly allowed in its own key is also
  // said, in its own words, by CRITICAL.
  {
    what: "connectors.permissions: an action out of deny, or out of ask back to its default",
    changes: (prev, next) => {
      const out: string[] = [];
      const appsBefore = prev.connectors?.permissions ?? {};
      const appsAfter = next.connectors?.permissions ?? {};
      // The level that applies: a tool's own, else the app's "*" (connectors.ts, permission), so a tool's own ask
      // under "*": deny is out of deny too.
      for (const slug of new Set([...Object.keys(appsBefore), ...Object.keys(appsAfter)])) {
        const applies = (levels: Record<string, string> | undefined, tool: string) => levels?.[tool] ?? levels?.["*"];
        for (const tool of new Set([...Object.keys(appsBefore[slug] ?? {}), ...Object.keys(appsAfter[slug] ?? {})])) {
          const was = applies(appsBefore[slug], tool);
          const level = applies(appsAfter[slug], tool);
          // Newly allowed in its own key is CRITICAL's to say; allowed by "*" once its own deny is gone isn't.
          if (level === was || appsAfter[slug]?.[tool] === "allow") continue;
          if (level === "allow") {
            out.push(`${slug}: ${tool} set to allow`);
            continue;
          }
          if (level === undefined ? was !== "allow" : was === "deny")
            out.push(`${slug}: ${tool === "*" ? "every action" : tool} set to ${level ?? "its default"}`);
        }
      }
      return out;
    },
  },
  {
    what: "connectors.disabled: an app turned back on",
    changes: (prev, next) => {
      const disabled = new Set(next.connectors?.disabled ?? []);
      return (prev.connectors?.disabled ?? []).filter((slug) => !disabled.has(slug)).map((slug) => `${slug} turned back on`);
    },
  },
  {
    what: "connections.off: an Apple app turned back on",
    changes: (prev, next) => {
      const off = new Set(next.connections?.off ?? []);
      return (prev.connections?.off ?? []).filter((id) => !off.has(id)).map((id) => `${id} turned on`);
    },
  },
  {
    what: "telemetry.shareConversations turned on",
    changes: (p, n) =>
      when(n.telemetry?.shareConversations === true && p.telemetry?.shareConversations !== true, () => "sharing conversations turned on"),
  },
  {
    what: "logs.mask turned off",
    changes: (p, n) => when(n.logs?.mask === false && p.logs?.mask !== false, () => "log masking turned off"),
  },
  // An alpha feature turned on (docs/localmuse/alpha-features.md): only the user does it; turning one off isn't.
  { what: "alpha: a feature turned on", changes: (p, n) => alphaTurnedOn(p, n) },
  {
    what: "friends.sharing: a friend shared more",
    changes: (prev, next) =>
      Object.keys(next.friends?.sharing ?? {}).flatMap((id) => {
        const wider = sharingWidened(prev.friends?.sharing?.[id], next.friends?.sharing?.[id]);
        const who = next.friends?.sharing?.[id]?.label ?? prev.friends?.sharing?.[id]?.label ?? `friend ${id}`;
        return when(wider.length > 0, () => `${who} is now shared ${wider.join(", ")}`);
      }),
  },
];

/** What settings_update refuses, by name, for the assistant (settings_update's description, the manual). */
export const REFUSED_SETTINGS: readonly string[] = FORBIDDEN.map((r) => r.what);
/** What settings_update asks the user first for (an Ask-only card), by name. */
export const ASK_FIRST_SETTINGS: readonly string[] = [...CRITICAL, ...LOOSENING].map((r) => r.what);
/** What only a hosted assistant's owner changes, by name. */
export const OWNER_ONLY_SETTINGS: readonly string[] = OWNER_ONLY.map((r) => r.what);

const run = (rules: SettingsRule[], prev: SettingsData, next: SettingsData) => rules.flatMap((r) => r.changes(prev, next));

/** The forbidden parts of a settings change, described ([] = none). */
export function forbiddenChanges(prev: SettingsData, next: SettingsData): string[] {
  return run(FORBIDDEN, prev, next);
}

/** The critical parts of a settings change, described for a notice or an approval card ([] = none). */
export function criticalChanges(prev: SettingsData, next: SettingsData): string[] {
  return [...forbiddenChanges(prev, next), ...run(CRITICAL, prev, next), ...looseningChanges(prev, next)];
}

/** The parts of a settings change only a hosted assistant's owner makes, described ([] = none). */
export function ownerOnlyChanges(prev: SettingsData, next: SettingsData): string[] {
  return run(OWNER_ONLY, prev, next);
}

/** The parts of a settings change that loosen a permission, described ([] = none). */
export function looseningChanges(prev: SettingsData, next: SettingsData): string[] {
  return run(LOOSENING, prev, next);
}

const CALENDAR_LEVEL = { off: 0, "free-busy": 1, details: 2 } as const;

/**
 * How `next` shares more than `prev` with one friend (docs/localmuse/friends.md: widening is Ask-only and
 * announced, narrowing never asks), described; [] when it doesn't.
 */
export function sharingWidened(prev: FriendSharingData | undefined, next: FriendSharingData | undefined): string[] {
  if (!next) return [];
  const out: string[] = [];
  if (next.mode === "also-proactive" && prev?.mode !== "also-proactive") out.push("contact on its own");
  if (CALENDAR_LEVEL[next.calendar ?? "off"] > CALENDAR_LEVEL[prev?.calendar ?? "off"]) out.push(`calendar (${next.calendar})`);
  const had = new Set(prev?.spaces ?? []);
  const extra = (next.spaces ?? []).filter((x) => !had.has(x));
  if (extra.length) out.push(`Spaces ${extra.join(", ")}`);
  if ((next.note ?? "") !== (prev?.note ?? "") && next.note) out.push("a changed note");
  // Rules only narrow; dropping or loosening them widens what the model may say.
  if ((next.rules ?? "") !== (prev?.rules ?? "")) out.push("changed rules");
  return out;
}
