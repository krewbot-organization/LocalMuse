// The assistant configures KrewBot (design §17, decisions of 2026-11-08): it changes settings.json through
// these helpers (never the file itself), each change shown as a card (with Undo unless it was critical),
// and asks for secrets with a card whose value goes straight here, never to the model.
import type { Services } from "../app.ts";
import { actOnCard, completeCard, findCard } from "../chats/cards.ts";
import { RpcError } from "../core/errors.ts";
import { sameServers } from "../mail/presets.ts";
import { GUEST_OWNER_ONLY, OTHERS_MAC } from "../devices/device-registry.ts";
import { criticalChanges, ownerOnlyChanges } from "../security/critical.ts";
import type { Device, Message } from "../protocol/models.ts";
import { alphaOn } from "./features.ts";
import { checkSettings, CHECK_IN_DEFAULTS, PROACTIVE_DEFAULTS, DEFAULT_TELEMETRY_URL, type SettingsData } from "./settings-file.ts";

type Section = keyof SettingsData;
export type SettingsChange = Partial<Record<Section, unknown>>;

/** The defaults, where a key is missing. */
export function withDefaults(d: SettingsData): SettingsData {
  return {
    // Every section settings.json has, as it is (browser, relay, gateway, timeZone…): settings_get showed only the
    // ones listed below, so the assistant read a missing section as "not set" and said sharing was off while it
    // was on (beta feedback 2026-11-25). The sections below come with their defaults filled in.
    ...structuredClone(d),
    telemetry: {
      shareConversations: d.telemetry?.shareConversations ?? false,
      bugReports: d.telemetry?.bugReports ?? true,
      url: d.telemetry?.url ?? DEFAULT_TELEMETRY_URL,
    },
    connections: { off: d.connections?.off ?? [], permissions: d.connections?.permissions ?? {} },
    logs: { mask: d.logs?.mask ?? true },
    tailscale: { enabled: d.tailscale?.enabled ?? false },
    pairing: { localOnly: d.pairing?.localOnly ?? false },
    assistantName: d.assistantName ?? "KrewBot",
    user: d.user ?? {},
    appearance: { theme: d.appearance?.theme ?? "system", avatarColor: d.appearance?.avatarColor ?? "coral" },
    model: d.model ?? {},
    fullAccess: d.fullAccess ?? false,
    checkIn: { ...CHECK_IN_DEFAULTS, ...d.checkIn },
    ...(alphaOn(d, "proactive") ? { proactive: { ...PROACTIVE_DEFAULTS, ...d.proactive } } : {}),
    skills: { disabled: d.skills?.disabled ?? [] },
    connectors: { disabled: d.connectors?.disabled ?? [], permissions: d.connectors?.permissions ?? {} },
    apps: { askEveryChange: d.apps?.askEveryChange ?? false },
    appLock: { afterMinutes: d.appLock?.afterMinutes ?? 5 },
    power: { keepAwake: d.power?.keepAwake ?? false, keepDiskAwake: d.power?.keepDiskAwake ?? false },
    network: {
      lanBind: d.network?.lanBind ?? "private",
      lanPort: d.network?.lanPort ?? 47111,
      tailnetPort: d.network?.tailnetPort ?? 47112,
    },
  };
}

/** `current` with `change` applied: objects merge one level deep, anything else replaces, null removes. */
export function merge(current: SettingsData, change: SettingsChange): SettingsData {
  const next: Record<string, unknown> = structuredClone(current);
  for (const [k, v] of Object.entries(change)) {
    if (v === null) delete next[k];
    else if (isObject(v) && isObject(next[k])) {
      const merged = { ...(next[k] as object), ...v } as Record<string, unknown>;
      // friends.sharing is one entry per friend: a change to one friend merges into that friend's entry
      // (keeping its label) and leaves the others alone (friends.md).
      if (k === "friends" && isObject(v.sharing) && isObject((next[k] as Record<string, unknown>).sharing)) {
        const sharing = { ...((next[k] as Record<string, unknown>).sharing as Record<string, unknown>) };
        for (const [id, entry] of Object.entries(v.sharing)) {
          if (entry === null) delete sharing[id];
          else if (isObject(entry) && isObject(sharing[id])) {
            const one = { ...(sharing[id] as object), ...entry } as Record<string, unknown>;
            for (const [kk, vv] of Object.entries(one)) if (vv === null) delete one[kk];
            sharing[id] = one;
          } else sharing[id] = entry;
        }
        merged.sharing = sharing;
      }
      for (const [kk, vv] of Object.entries(merged)) if (vv === null) delete merged[kk];
      next[k] = merged;
    } else next[k] = v;
  }
  return next as SettingsData;
}

/** Leaf-level differences, as dotted keys. */
export function differences(prev: SettingsData, next: SettingsData): Array<{ key: string; from: unknown; to: unknown }> {
  const out: Array<{ key: string; from: unknown; to: unknown }> = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (isObject(a) || isObject(b)) {
      const keys = new Set([...Object.keys(isObject(a) ? a : {}), ...Object.keys(isObject(b) ? b : {})]);
      for (const k of keys) walk(isObject(a) ? a[k] : undefined, isObject(b) ? b[k] : undefined, path ? `${path}.${k}` : k);
    } else if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) out.push({ key: path, from: a ?? null, to: b ?? null });
  };
  walk(prev, next, "");
  return out;
}

/** Checks a change without applying it; returns the errors. */
export function checkChange(current: SettingsData, change: SettingsChange): string[] {
  if ("$schema" in change) return ["$schema can't be changed"];
  return checkSettings(JSON.stringify(merge(current, change)));
}

/** Applies a change and posts its card in `chatId`. */
export function applyChange(s: Services, chatId: string, change: SettingsChange, undoable: boolean): Message {
  const prev = s.settings.file.value;
  const next = merge(prev, s.connectors.keepOthersMacs(prev, change, s.chats.askerOf(chatId)));
  const changes = differences(prev, next);
  const previous: Record<string, unknown> = {};
  for (const k of Object.keys(change)) previous[k] = (prev as Record<string, unknown>)[k] ?? null;
  s.settings.file.update((d) => {
    for (const k of Object.keys(d)) delete (d as Record<string, unknown>)[k];
    Object.assign(d, next);
  });
  return s.chats.addMessage(chatId, "system", [{ type: "card", card: "settings_changed", settings: { changes, previous, undoable } }]);
}

/**
 * Undo on a settings_changed card: puts back only the keys the change touched, from
 * the card's `changes`, all or none: a key changed since (a list's item it added gone, or one it removed back)
 * refuses the whole undo. Checked like the same change in Settings: a hosted assistant's guest can't undo what
 * only the owner changes, and what it turns back on is announced.
 */
export function undoChange(s: Services, messageId: string, device: Pick<Device, "isHost" | "name" | "account">): void {
  const found = findCard(s.chats, messageId, "settings_changed");
  const card = found.card;
  if (!card.settings?.undoable) throw RpcError.conflict("That change can't be undone here; change it in Settings");
  if (card.undone) throw RpcError.conflict("That's already undone");
  const now = s.settings.file.value;
  const next = structuredClone(now) as Record<string, unknown>;
  const previous = (card.settings.previous ?? {}) as Record<string, unknown>;
  const changedSince: string[] = [];
  for (const c of card.settings.changes) {
    const path = pathOf(c.key, [next, previous]);
    const current = get(next, path) ?? null;
    const from = c.from ?? null;
    const to = c.to ?? null;
    if ((Array.isArray(from) || Array.isArray(to)) && (Array.isArray(from) || from === null) && (Array.isArray(to) || to === null)) {
      // A list: its items, so a later change to other items doesn't block this one.
      const was = (from ?? []) as unknown[];
      const became = (to ?? []) as unknown[];
      const has = (list: unknown[], x: unknown) => list.some((y) => same(x, y));
      const added = became.filter((x) => !has(was, x));
      const removed = was.filter((x) => !has(became, x));
      const items = Array.isArray(current) ? current : [];
      if ((current !== null && !Array.isArray(current)) || added.some((x) => !has(items, x)) || removed.some((x) => has(items, x))) {
        changedSince.push(c.key);
        continue;
      }
      const back = [...items.filter((x) => !has(added, x)), ...removed];
      set(next, path, back.length || from !== null ? back : null);
    } else if (!same(current, to)) changedSince.push(c.key);
    else set(next, path, from);
  }
  if (changedSince.length) throw RpcError.conflict(`Changed since: ${changedSince.join(", ")}. Change it in Settings.`);
  const after = next as SettingsData;
  if (s.account.roleOf(device) === "guest" && ownerOnlyChanges(now, after).length) throw RpcError.forbidden(GUEST_OWNER_ONLY);
  if (s.connectors.changesOthersMac(now, after, s.account.macAccount(device))) throw RpcError.forbidden(OTHERS_MAC);
  const turnedOn = criticalChanges(now, after);
  if (turnedOn.length) s.critical.announce(device, `Undoing a settings change: ${turnedOn.join("; ")}`);
  s.settings.file.update((d) => {
    for (const k of Object.keys(d)) delete (d as Record<string, unknown>)[k];
    Object.assign(d, after);
  });
  card.undone = true;
  s.chats.updateMessage(found.message);
}

/** A dotted key's path, record keys with dots in them included: the longest key that's there, at each level. */
function pathOf(key: string, roots: unknown[]): string[] {
  const parts = key.split(".");
  const path: string[] = [];
  let nodes = roots;
  for (let i = 0; i < parts.length;) {
    let n = parts.length;
    while (n > i + 1 && !nodes.some((o) => isObject(o) && parts.slice(i, n).join(".") in o)) n--;
    const k = parts.slice(i, n).join(".");
    path.push(k);
    nodes = nodes.map((o) => (isObject(o) ? o[k] : undefined));
    i = n;
  }
  return path;
}

function get(root: Record<string, unknown>, path: string[]): unknown {
  let o: unknown = root;
  for (const k of path) o = isObject(o) ? o[k] : undefined;
  return o;
}

/** Sets a key (null removes it), making the objects on its way. */
function set(root: Record<string, unknown>, path: string[], value: unknown): void {
  let o = root;
  for (const k of path.slice(0, -1)) {
    if (!isObject(o[k])) o[k] = {};
    o = o[k] as Record<string, unknown>;
  }
  const last = path.at(-1)!;
  if (value === null) delete o[last];
  else o[last] = value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What the user typed into a secret_request card, taken to where it belongs. */
export async function submitSecret(
  s: Services,
  device: Device,
  messageId: string,
  value: string,
  confirmServers = false,
): Promise<Message> {
  const found = findCard(s.chats, messageId, "secret_request", { open: true });
  const secret = found.card.secret;
  if (!secret) throw RpcError.conflict("That card has no secret");
  return actOnCard(found, async () => {
    try {
      const v = value.trim();
      switch (secret.kind) {
        case "model-token":
          if (!secret.provider) throw RpcError.invalidParams("The card has no provider");
          await s.settings.setModel(secret.provider, v, {
            model: secret.model ?? s.settings.model.model,
            fastModel: s.settings.model.fastModel,
            voiceModel: s.settings.model.voiceModel,
          });
          break;
        case "tavily-key":
          await s.settings.setTavilyKey(v);
          break;
        case "mail-password":
          if (!secret.email) throw RpcError.invalidParams("The card has no email address");
          {
            // Never repoints an account without the user's say (security audit 2026-12-03, #13): the card then
            // shows "Servers changed" and its button confirms.
            const next = s.mailAccounts.serversFor(secret.email, secret);
            const saved = s.mailAccounts.savedServers(secret.email);
            if (saved && next && !sameServers(saved, next) && !confirmServers) {
              secret.previousServers = saved;
              throw RpcError.conflict("This changes the account's servers: check them on the card and confirm");
            }
          }
          await s.mailAccounts.connect({
            email: secret.email,
            password: v,
            ...(secret.preset ? { preset: secret.preset } : {}),
            ...(secret.servers ? { servers: secret.servers } : {}),
          });
          break;
      }
    } catch (err) {
      secret.error = err instanceof Error ? err.message : String(err);
      s.chats.updateMessage(found.message);
      throw err;
    }
    delete secret.error;
    return completeCard(s.chats, found);
  });
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
