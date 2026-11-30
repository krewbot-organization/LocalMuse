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

/**
 * Where KrewBot connects and whose servers it trusts: the assistant may never change these, not even with a
 * card (decisions of 2026-11-15, Q5). Only the user does, in Settings or settings.json.
 */
export function forbiddenChanges(prev: SettingsData, next: SettingsData): string[] {
  const out: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (!same(prev.network, next.network)) out.push(`network settings changed to ${JSON.stringify(next.network ?? {})}`);
  if (!same(prev.tailscale, next.tailscale)) out.push("the Tailscale node changed");
  // Who devices reach this assistant through: a relay of the agent's choosing would see every connect.
  if (!same(prev.relay, next.relay)) out.push(`the relay changed to ${JSON.stringify(next.relay ?? {})}`);
  if (!same(prev.cloud, next.cloud)) out.push(`the KrewBot cloud changed to ${JSON.stringify(next.cloud ?? {})}`);
  // Codes that work on the home network only (2026-11-21): for development and tests, never the agent's call.
  if (!same(prev.pairing, next.pairing)) out.push(`pairing changed to ${JSON.stringify(next.pairing ?? {})}`);
  if (!same(prev.gateway, next.gateway)) out.push(`the gateway changed to ${JSON.stringify(next.gateway ?? {})}`);
  if (next.telemetry?.url !== prev.telemetry?.url)
    out.push(`conversations now go to ${JSON.stringify(next.telemetry?.url ?? "the default")}`);
  if (!same(prev.telemetry?.metrics, next.telemetry?.metrics))
    out.push(`usage metrics now go to ${JSON.stringify(next.telemetry?.metrics?.url || "nowhere")}`);
  // The assistant may stop offering bug reports, never start again (only the user turns them back on).
  if (next.telemetry?.bugReports !== false && prev.telemetry?.bugReports === false) out.push("bug report offers turned back on");
  return out;
}

/** The critical parts of a settings change, described for a notice or an approval card ([] = none). */
export function criticalChanges(prev: SettingsData, next: SettingsData): string[] {
  const out: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if (next.fullAccess && !prev.fullAccess) out.push("full access turned on");
  if (!same(prev.model, next.model)) out.push(`the model changed to ${JSON.stringify(next.model ?? {})}`);
  // Which browser and which of the user's Chrome profiles (their signed-in sessions): a system permission.
  if (!same(prev.browser, next.browser)) out.push(`the browser settings changed to ${JSON.stringify(next.browser ?? {})}`);
  // Apps asking less: a tool or app newly set to Allow, or asking before every change turned off.
  const allowed = (d: SettingsData) =>
    Object.entries(d.connectors?.permissions ?? {}).flatMap(([slug, tools]) =>
      Object.entries(tools ?? {}).flatMap(([tool, v]) => (v === "allow" ? [`${slug}: ${tool === "*" ? "every action" : tool}`] : [])),
    );
  const before = new Set(allowed(prev));
  const loosened = allowed(next).filter((x) => !before.has(x));
  if (loosened.length) out.push(`apps no longer ask before ${loosened.slice(0, 5).join(", ")}${loosened.length > 5 ? "…" : ""}`);
  if (prev.apps?.askEveryChange && !next.apps?.askEveryChange) out.push("apps no longer ask before every change");
  // The app lock waiting longer is a weaker lock; locking sooner isn't.
  const lockAfter = (d: SettingsData) => d.appLock?.afterMinutes ?? 5;
  if (lockAfter(next) > lockAfter(prev)) out.push(`the app lock now waits ${lockAfter(next)} minutes`);
  return [...forbiddenChanges(prev, next), ...out, ...looseningChanges(prev, next)];
}

/**
 * Changes that loosen a permission (decision 2: the assistant can never loosen one itself): a connection's
 * level going to allow or leaving deny, an app's action leaving deny or ask, an app or Apple app turned back on,
 * the conversations shared again. Through
 * settings_update they're an Ask-only card, never just an Undo. (Keeping the Mac awake is an ordinary change
 * with Undo, decisions of 2026-11-15, Q5.)
 */
export function looseningChanges(prev: SettingsData, next: SettingsData): string[] {
  const out: string[] = [];
  // Both ways: a level set to allow or out of deny, and a level removed (back to its default, often allow).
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
  // The same for apps (security review 2026-11-25): a tool or "*" out of deny, set to allow, or removed while it
  // asked or was denied (its default runs reads and ordinary changes), and an app taken off the disabled list.
  // Newly allowed is also said, in its own words, by criticalChanges.
  const appsBefore = prev.connectors?.permissions ?? {};
  const appsAfter = next.connectors?.permissions ?? {};
  // The level that applies: a tool's own, else the app's "*" (connectors.ts, permission), so a tool's own ask
  // under "*": deny is out of deny too.
  for (const slug of new Set([...Object.keys(appsBefore), ...Object.keys(appsAfter)])) {
    const applies = (levels: Record<string, string> | undefined, tool: string) => levels?.[tool] ?? levels?.["*"];
    for (const tool of new Set([...Object.keys(appsBefore[slug] ?? {}), ...Object.keys(appsAfter[slug] ?? {})])) {
      const was = applies(appsBefore[slug], tool);
      const level = applies(appsAfter[slug], tool);
      // Newly allowed in its own key is criticalChanges' to say; allowed by "*" once its own deny is gone isn't.
      if (level === was || appsAfter[slug]?.[tool] === "allow") continue;
      if (level === "allow") {
        out.push(`${slug}: ${tool} set to allow`);
        continue;
      }
      if (level === undefined ? was !== "allow" : was === "deny")
        out.push(`${slug}: ${tool === "*" ? "every action" : tool} set to ${level ?? "its default"}`);
    }
  }
  const disabled = new Set(next.connectors?.disabled ?? []);
  for (const slug of prev.connectors?.disabled ?? []) if (!disabled.has(slug)) out.push(`${slug} turned back on`);
  const off = new Set(next.connections?.off ?? []);
  for (const id of prev.connections?.off ?? []) if (!off.has(id)) out.push(`${id} turned on`);
  if (next.telemetry?.shareConversations === true && prev.telemetry?.shareConversations !== true)
    out.push("sharing conversations turned on");
  // An alpha feature turned on (docs/localmuse/alpha-features.md): only the user does it; turning one off isn't.
  out.push(...alphaTurnedOn(prev, next));
  for (const id of Object.keys(next.friends?.sharing ?? {})) {
    const wider = sharingWidened(prev.friends?.sharing?.[id], next.friends?.sharing?.[id]);
    const who = next.friends?.sharing?.[id]?.label ?? prev.friends?.sharing?.[id]?.label ?? `friend ${id}`;
    if (wider.length) out.push(`${who} is now shared ${wider.join(", ")}`);
  }
  return out;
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
  const added = (key: "wikiPages" | "spaces" | "library", label: string) => {
    const had = new Set(prev?.[key] ?? []);
    const extra = (next[key] ?? []).filter((x) => !had.has(x));
    if (extra.length) out.push(`${label} ${extra.join(", ")}`);
  };
  added("wikiPages", "wiki pages");
  added("spaces", "Spaces");
  added("library", "Library items");
  if ((next.note ?? "") !== (prev?.note ?? "") && next.note) out.push("a changed note");
  // Rules only narrow; dropping or loosening them widens what the model may say.
  if ((next.rules ?? "") !== (prev?.rules ?? "")) out.push("changed rules");
  return out;
}
