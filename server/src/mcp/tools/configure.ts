import { OTHERS_MAC } from "../../devices/device-registry.ts";
import { z } from "zod";
import type { Services } from "../../app.ts";
import { recentProblems } from "../../core/log.ts";
import { existsSync, readFileSync } from "node:fs";
import {
  ASK_FIRST_SETTINGS,
  criticalChanges,
  forbiddenChanges,
  OWNER_ONLY_SETTINGS,
  ownerOnlyChanges,
  REFUSED_SETTINGS,
} from "../../security/critical.ts";
import { applyChange, checkChange, differences, merge, withDefaults, type SettingsChange } from "../../settings/agent-settings.ts";
import { checkSettings, SettingsSchema } from "../../settings/settings-file.ts";
import { withApproval } from "../approval.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { defineTool } from "../endpoint.ts";
import { deviceLabel, deviceLabels } from "../../devices/names.ts";
import { presetFor, sameServers, unencryptedServers } from "../../mail/presets.ts";
import { listedId } from "../listed-id.ts";

/** Removes a mail and calendar account. */
export async function removeAccount(s: Services, id: string): Promise<void> {
  await s.mailAccounts.remove(id);
}

interface SchemaNode {
  description?: string;
  type?: string;
  properties?: Record<string, SchemaNode>;
  patternProperties?: Record<string, SchemaNode>;
  anyOf?: SchemaNode[];
  const?: unknown;
  items?: SchemaNode;
  minimum?: number;
  maximum?: number;
}

/**
 * Settings that aren't the assistant's to change, named in one line rather than described: the ones settings_update
 * refuses (critical.ts) and the push key, set with `krewbot push set-key`.
 */
export const HANDS_OFF: readonly string[] = [...REFUSED_SETTINGS.filter((w) => /^[\w.]+$/.test(w)), "push"];

/**
 * What each settings key does, from the schema (the same text `krewbot settings schema` prints): its type or
 * values, its range, and its description. Objects and records (`friends.sharing.<key>`) are walked, so every
 * sub-key is listed under its own path; a record's sub-keys without a description of their own are left to its
 * line, and the hands-off settings get one line.
 */
export function describeSettings(): string {
  const lines: string[] = [`- ${HANDS_OFF.join(", ")}: set by the user or the host; settings_update refuses most of them.`];
  const kind = (n: SchemaNode): string => {
    if (n.anyOf?.every((o) => o.const !== undefined)) return n.anyOf.map((o) => JSON.stringify(o.const)).join(" | ");
    if (n.type === "array" && n.items) return `array of ${kind(n.items)}`;
    const range =
      n.minimum !== undefined && n.maximum !== undefined
        ? ` ${n.minimum}–${n.maximum}`
        : n.minimum !== undefined
          ? ` ≥ ${n.minimum}`
          : n.maximum !== undefined
            ? ` ≤ ${n.maximum}`
            : "";
    return `${n.type ?? "any"}${range}`;
  };
  const walk = (n: SchemaNode, key: string) => {
    if (HANDS_OFF.includes(key)) return;
    const record = n.patternProperties ? Object.values(n.patternProperties)[0] : undefined;
    if (key && (n.description || !(n.properties || record || key.includes("<key>"))))
      lines.push(`- ${key}${n.properties || record ? "" : ` (${kind(n)})`}${n.description ? `: ${n.description}` : ""}`);
    for (const [k, v] of Object.entries(n.properties ?? {})) if (k !== "$schema") walk(v, key ? `${key}.${k}` : k);
    if (record) walk(record, `${key}.<key>`);
  };
  walk(SettingsSchema as SchemaNode, "");
  return lines.join("\n");
}

/** Asked what's set to Always, the assistant looked here: it isn't, and the user sees it in the app. */
const NOT_SETTINGS =
  "The user's \"Always allow\" choices aren't settings, and you can't read them: they're in Settings → Privacy & Security, under \"Set to Always by you\", on the Mac or the iPhone.";

/**
 * The assistant configures KrewBot (design §17, decisions of 2026-11-08): reads and changes settings
 * (changes that loosen a permission or touch security are an Ask-only card, the rest apply with an Undo card), asks for secrets with a card,
 * checks its own status, and removes devices, accounts and connectors or restarts, with approval.
 */
export function configureTools(s: Services, opts: { restart?: () => void }) {
  return [
    defineTool({
      name: "settings_get",
      title: "Read KrewBot's settings",
      description:
        "KrewBot's settings (settings.json) as they are now, with the defaults filled in, and what each key does. Secrets and records (accounts, devices, connectors) are never in it. Your file tools can't reach the file, on purpose: it controls the sandbox. The apps' Settings and edits to the file on the server change the same file. Keys a hosting policy enforces can't be changed: the service that hosts the assistant manages them.",
      input: {},
      readOnly: true,
      handler: (ctx) => ({
        text: `Current settings (defaults filled in):\n${JSON.stringify(withDefaults(s.connectors.settingsFor(s.settings.file.value, s.chats.askerOf(ctx.chatId))), null, 2)}\n\nKeys:\n${describeSettings()}\n\n${NOT_SETTINGS}`,
      }),
    }),
    defineTool({
      name: "settings_update",
      title: "Change KrewBot's settings",
      description: `Change settings.json. \`change\` holds only the sections to change, e.g. {"checkIn": {"startHour": 8}} or {"skills": {"disabled": ["notes"]}}; objects merge one level deep (friends.sharing per friend: {"friends": {"sharing": {"<id>": {"calendar": "free-busy"}}}} changes only that friend), arrays replace, null removes a key (back to its default). Refused (only the user changes these, in Settings or settings.json): ${REFUSED_SETTINGS.join("; ")}. Asks the user first, with a one-tap card that never offers Always: ${ASK_FIRST_SETTINGS.join("; ")}. Everything else applies right away with an Undo card. On a hosted assistant only its owner changes these: ${OWNER_ONLY_SETTINGS.join("; ")}. Model tokens and other secrets aren't settings: use request_secret.`,
      input: {
        change: z.record(z.string(), z.unknown()).describe("The sections to change"),
      },
      handler: async (ctx, { change }) => {
        const c = change as SettingsChange;
        const prev = s.settings.file.value;
        const whole = s.connectors.keepOthersMacs(prev, c, s.chats.askerOf(ctx.chatId));
        const errors = checkChange(prev, whole);
        if (errors.length) return { text: `Not changed: ${errors.join("; ")}`, isError: true };
        if (!s.onMac && (c as { fullAccess?: unknown }).fullAccess === false)
          return { text: "A server without a Mac (a container, VPS or cloud machine) always works with full access.", isError: true };
        const next = merge(prev, whole);
        const diff = differences(prev, next);
        if (!diff.length) return { text: "Nothing to change: that's how it's set already." };
        const forbidden = forbiddenChanges(prev, next);
        if (forbidden.length)
          return {
            text: `Refused: only the user changes this (${forbidden.join("; ")}). Tell them where: Settings in the app, or settings.json.`,
            isError: true,
          };
        // A guest's chat: what only the owner changes in Settings, the owner alone changes.
        const ownerOnly = ownerOnlyChanges(prev, next);
        if (ownerOnly.length && s.chats.askerOf(ctx.chatId) !== "")
          return {
            text: `Refused: only the assistant's owner can change this (${ownerOnly.join("; ")}). Tell the user to ask the owner.`,
            isError: true,
          };
        if (s.connectors.changesOthersMac(prev, next, s.chats.askerOf(ctx.chatId)))
          return { text: `Refused: ${OTHERS_MAC}`, isError: true };
        const critical = [...criticalChanges(prev, next), ...s.connectors.macFeedTurnedOn(prev, next)];
        const summary =
          diff.map((d) => `${d.key}: ${JSON.stringify(d.from)} → ${JSON.stringify(d.to)}`).join("; ") +
          (next.alpha?.cua && !prev.alpha?.cua
            ? ". Allow the model to see and control Mac apps without per-action approvals, including unattended tasks. Batches can miss confirmations."
            : "");
        const apply = async () => {
          applyChange(s, ctx.chatId, c, !critical.length);
          const restartNeeded = diff.some((d) => d.key === "network.lanPort" || d.key === "network.tailnetPort");
          return { text: `Changed: ${summary}.${restartNeeded ? " Port changes apply after a restart (restart_server)." : ""}` };
        };
        if (!critical.length) return apply();
        const owner = ownerOnly.length && s.account.hosted ? " (only the owner can allow this)" : "";
        return withApproval(s.approvals, ctx, "settings_update", c, `Change settings${owner}: ${summary}`, apply, {
          kind: next.fullAccess && !prev.fullAccess ? "full-access" : "security-settings",
          askOnly: true,
        });
      },
    }),
    defineTool({
      name: "request_secret",
      title: "Ask the user for a secret",
      description:
        "Show a card with a field for a secret KrewBot needs: model-token (for provider, optionally model), tavily-key (web search fallback), mail-password (an app-specific password for an email account: iCloud/Yahoo preset or the servers; an iCloud or Yahoo address always uses its preset; other servers are shown on the card for the user to confirm, always encrypted: TLS, or STARTTLS when secure is false, and an https:// CalDAV URL). The value goes straight to the server; you never see it. Check the result later with krewbot_status. Never ask for a secret in the chat itself.",
      input: {
        kind: z.enum(["model-token", "tavily-key", "mail-password"]),
        reason: z.string().min(3).max(300).describe("One line shown on the card"),
        provider: z
          .enum(["claude-subscription", "anthropic", "openai", "openrouter", "google"])
          .optional()
          .describe("model-token: whose token"),
        model: z.string().max(200).optional().describe("model-token: the model to use; empty = the provider's default"),
        email: z.string().max(320).optional().describe("mail-password: the address"),
        preset: z.enum(["icloud", "yahoo"]).optional().describe("mail-password: a known provider"),
        servers: z
          .object({
            imap: z.object({ host: z.string(), port: z.number().int(), secure: z.boolean() }),
            smtp: z.object({ host: z.string(), port: z.number().int(), secure: z.boolean() }),
            caldav: z.string().optional(),
          })
          .optional()
          .describe("mail-password: the servers when there's no preset"),
      },
      handler: (ctx, a) => {
        if (a.kind === "model-token" && !a.provider) return { text: "Say which provider the token is for.", isError: true };
        if (a.kind === "mail-password" && (!a.email || (!a.preset && !a.servers && !presetFor(a.email))))
          return { text: "Give the email address and a preset or the servers.", isError: true };
        // Where an app password goes is the user's to see (security audit 2026-12-03): an iCloud or Yahoo
        // address gets its preset; other servers go on the card, and a change to an account's servers says so.
        const preset = a.email ? (presetFor(a.email) ?? a.preset) : undefined;
        const servers =
          a.kind === "mail-password" && a.email ? s.mailAccounts.serversFor(a.email, { preset, servers: a.servers }) : undefined;
        const unencrypted = servers && unencryptedServers(servers);
        if (unencrypted) return { text: `${unencrypted}.`, isError: true };
        const saved = servers && s.mailAccounts.savedServers(a.email!);
        const previousServers = saved && !sameServers(saved, servers) ? saved : undefined;
        // The model's key and the search key are the owner's (security review 2026-12-06): asked in a guest's chat,
        // the card goes to the owner's main chat, with a notification.
        const toOwner = (a.kind === "model-token" || a.kind === "tavily-key") && s.chats.askerOf(ctx.chatId) !== "";
        const chatId = toOwner ? s.chats.mainChatId() : ctx.chatId;
        s.chats.addMessage(chatId, "system", [
          {
            type: "card",
            card: "secret_request",
            secret: {
              kind: a.kind,
              reason: a.reason,
              // The passcode only locks the app now (decision 12): no secret card asks for it.
              critical: false,
              ...(a.provider ? { provider: a.provider } : {}),
              ...(a.model ? { model: a.model } : {}),
              ...(a.email ? { email: a.email.trim().toLowerCase() } : {}),
              ...(a.kind === "mail-password" && preset ? { preset } : {}),
              ...(a.kind === "mail-password" && !preset && servers ? { servers } : {}),
              ...(previousServers ? { previousServers } : {}),
            },
          },
        ]);
        if (toOwner) {
          s.events.publish({
            type: "alert",
            chatId,
            title: s.settings.assistantName,
            body:
              a.kind === "model-token"
                ? "A guest's chat needs a new model key: open the card."
                : "A guest's chat needs the Tavily key: open the card.",
          });
          return {
            text: `A guest can't set the ${a.kind}: the card went to the assistant's owner. Tell the user their owner was asked to fix it.`,
          };
        }
        return {
          text: `A card for the ${a.kind} is showing in the chat. Carry on; check krewbot_status later.`,
        };
      },
    }),
    defineTool({
      name: "krewbot_status",
      core: true,
      title: "KrewBot's status",
      description:
        "How KrewBot is running right now: version, model and its status, first run, the guided setup's steps, passcode, Tailscale, addresses, paired devices, accounts and their health, connectors, settings.json validity, and the last warnings and errors from the server log (secrets removed). Use it before troubleshooting.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const info = s.info();
        const file = s.settings.file.path;
        const fileErrors = existsSync(file) ? checkSettings(readFileSync(file, "utf8")) : [];
        const devices = s.devices.list();
        const accounts = s.accountsApi.all();
        const connectors = s.connectors.list(s.chats.askerOf(ctx.chatId));
        const problems = recentProblems(50);
        const lines = [
          `KrewBot ${info.version}${info.hosted ? " (hosted: devices are added from the user's KrewBot account)" : info.headless ? " (server without a Mac)" : ""}; assistant name "${info.assistantName}"`,
          `Model: ${info.model.provider ?? "none"}${info.model.model ? ` / ${info.model.model}` : ""}, status ${info.model.status}`,
          // "recommended" names a mode, not a model: say which model this Mac runs, so the assistant can name it.
          ...(info.model.provider === "mac-local"
            ? [
                ((m) => `Model on this Mac: ${m ? `${m.name} (${m.id})` : "none yet"}, ${s.localModel.info().context} tokens per chat`)(
                  s.localModel.current(),
                ),
              ]
            : []),
          `First run finished: ${info.setupDone ? "yes" : "no"}. Passcode: ${info.passcode.set ? "set" : "not set"}${info.passcode.lockedUntil ? `, locked until ${withOffset(info.passcode.lockedUntil, ctx.timeZone)}` : ""}`,
          `Full access: ${info.fullAccess ? "on" : "off"}`,
          `Tailscale: ${info.tailscale.state}${info.tailscale.via === "system" ? ` via the Tailscale app (${info.tailscale.address})` : info.tailscale.dnsName ? ` as ${info.tailscale.dnsName}` : ""}${info.tailscale.error ? ` (${info.tailscale.error})` : ""}`,
          `Reachable at: ${info.addresses.join(", ") || "only this machine"}`,
          `Devices: ${((names) => devices.map((d) => `${names.get(d.id) ?? d.name} [${d.id}] ${d.platform}${d.isHost ? " (host)" : ""}${d.connected ? " connected" : ""}`))(deviceLabels(devices)).join("; ") || "none"}`,
          `Accounts: ${accounts.map((a) => `${a.provider} ${a.email} [${a.id}] ${a.status}`).join("; ") || "none"}`,
          `Connectors: ${connectors.map((c) => `${c.name} [${c.id}] ${c.enabled ? "on" : "off"}, ${c.status}${c.error ? ` (${c.error})` : ""}`).join("; ") || "none"}`,
          `Composio sign-in (apps "via Composio"): ${((c) => (c.status === "none" ? "not signed in" : c.status === "ok" ? "signed in" : `${c.status}${c.error ? ` (${c.error})` : ""}`))(s.connectors.composioSignInStatus())}`,
          `Web search: ${info.webSearch.service ?? "none"}${info.webSearch.tavilyKey ? " (Tavily key saved)" : ""}`,
          `Guided setup (krewbot-setup), the steps that apply here, in order: ${s.setupSteps(s.chats.askerOf(ctx.chatId)).join(", ")}`,
          `settings.json: ${fileErrors.length ? `INVALID, the last good settings are in effect: ${fileErrors.join("; ")}` : "valid"}`,
          "",
          problems.length ? `Recent warnings and errors:\n${problems.join("\n")}` : "No recent warnings or errors.",
        ];
        return { text: lines.join("\n") };
      },
    }),
    defineTool({
      name: "remove_device",
      title: "Remove a paired device",
      description: "Unpair a device (ids from krewbot_status); it's disconnected at once. Needs the user's approval (one tap).",
      input: { id: listedId() },
      handler: async (ctx, { id }) => {
        const d = s.devices.list().find((x) => x.id === id);
        if (!d) return { text: "No such device.", isError: true };
        if (d.isHost) return { text: "The server's own device can't be removed.", isError: true };
        const name = deviceLabel(d, s.devices.list());
        return withApproval(
          s.approvals,
          ctx,
          "remove_device",
          { id },
          `Remove the device “${name}” (${d.platform})`,
          async () => {
            s.devices.remove(id);
            return { text: `${name} is removed.` };
          },
          { kind: "devices" },
        );
      },
    }),
    defineTool({
      name: "disconnect_account",
      title: "Disconnect an account",
      description:
        "Disconnect a mail and calendar account (ids from krewbot_status); its tokens or password are deleted. Needs the user's approval (one tap).",
      input: { id: listedId() },
      handler: async (ctx, { id }) => {
        const a = s.accountsApi.all().find((x) => x.id === id);
        if (!a) return { text: "No such account.", isError: true };
        return withApproval(
          s.approvals,
          ctx,
          "disconnect_account",
          { id },
          `Disconnect ${a.email} (${a.provider})`,
          async () => {
            await removeAccount(s, id);
            return { text: `${a.email} is disconnected.` };
          },
          { kind: "accounts" },
        );
      },
    }),
    defineTool({
      name: "remove_connector",
      title: "Remove a connector",
      description:
        "Remove a connector (a remote MCP server; ids from krewbot_status) and its sign-in. Needs the user's approval. To turn one off instead, use settings_update on connectors.disabled.",
      input: { id: listedId() },
      handler: async (ctx, { id }) => {
        const c = s.connectors.list(s.chats.askerOf(ctx.chatId)).find((x) => x.id === id);
        if (!c) return { text: "No such connector.", isError: true };
        return withApproval(
          s.approvals,
          ctx,
          "remove_connector",
          { id },
          `Remove the connector “${c.name}” (${c.url})`,
          async () => {
            await s.connectors.remove(id);
            return { text: `${c.name} is removed.` };
          },
          { kind: "manage-krewbot" },
        );
      },
    }),
    defineTool({
      name: "restart_server",
      title: "Restart KrewBot",
      description:
        "Restart the KrewBot server (needed after changing ports). Every device reconnects within seconds. Needs the user's approval.",
      input: { reason: z.string().min(3).max(200) },
      handler: async (ctx, { reason }) => {
        const restart = opts.restart;
        if (!restart)
          return { text: "This server can't restart itself (nothing would start it again). Ask the user to restart it.", isError: true };
        return withApproval(
          s.approvals,
          ctx,
          "restart_server",
          { reason },
          `Restart KrewBot: ${reason}`,
          async () => {
            // After this reply: the restart waits for nothing, so give the turn a moment to finish.
            setTimeout(restart, 3000);
            return { text: "Restarting in a few seconds. Finish your reply briefly; devices reconnect by themselves." };
          },
          { kind: "manage-krewbot" },
        );
      },
    }),
  ];
}
