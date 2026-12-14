#!/usr/bin/env bun
// KrewBot server entry point, and its CLI: `krewbot help` lists the commands (src/cli/help.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_INTERFACES, startApp, type AppOptions } from "./app.ts";
import { isTransferTarget, receiveTransfer } from "./migration/receiver.ts";
import { isCloudMoveTarget, policyGateway, readMoveFile, receiveCloudMove } from "./move/target.ts";
import { readGeneration } from "./relay/gateway.ts";
import { DOCKER_SECRET_PATH, FileSecretStore, secretKey } from "./secrets/secret-store.ts";
import { LocalMuseClient } from "./client/client.ts";
import { parseDuration, printPairing, serverWelcome } from "./cli/welcome.ts";
import { COMMANDS, helpText, wantsHelp } from "./cli/help.ts";
import { interactive, readSecret } from "./cli/prompt.ts";
import { modelTokenTarget } from "./cli/model-token.ts";
import { defaultDirs } from "./core/paths.ts";
import { DEFAULT_PORTS } from "./protocol/http.ts";
import { HOSTED_PAIR_HERE, MAX_PAIRING_VALID_MS } from "./devices/device-registry.ts";
import { SUPPORT_CONTACT } from "./relay/registration.ts";
import type { EventEnvelope } from "./protocol/events.ts";
import { checkSettings, SettingsSchema, type SettingsData } from "./settings/settings-file.ts";
import { existsSync } from "node:fs";

// A bare `krewbot` prints the help; the server is `krewbot serve` (the container's CMD, the Mac app's launch).
const [command, ...args] = process.argv.slice(2);
/** How many times `krewbot pair` (at a terminal) shows a new code after one expires, as the apps do. */
const PAIR_REFRESHES = 3;
const dirs = defaultDirs();
/**
 * Whether the server runs on the user's own Mac: this is the one place that decides it, from the operating
 * system. KREWBOT_NOT_MAC=1 is for tests only (a Mac standing in for a remote machine, test/support/fake-host).
 */
const onMac = process.platform === "darwin" && process.env.KREWBOT_NOT_MAC !== "1";
const internalPort = Number(process.env.KREWBOT_PORT ?? DEFAULT_PORTS.internal);

/** What to do when the server isn't running: on a Mac the app runs it; elsewhere `serve` (or the container). */
const notRunning = onMac
  ? "KrewBot server isn't running. Start it by opening the KrewBot app (or: krewbot serve)."
  : "KrewBot server isn't running. Start it with: krewbot serve (in Docker: docker start <container>).";

/** The server on this machine, as its host device; a clear line, not a stack, when it isn't running. */
async function localClient(): Promise<LocalMuseClient> {
  let token: string;
  try {
    token = readFileSync(join(dirs.dataDir, "host-token"), "utf8").trim();
  } catch {
    fail(notRunning);
  }
  try {
    return await LocalMuseClient.connect(`http://127.0.0.1:${internalPort}`, token);
  } catch {
    fail(notRunning);
  }
}

/** The relay link in plain words. */
function linkWords(link: "off" | "connecting" | "ready" | "error", error?: string): string {
  if (link === "ready") return "connected";
  if (link === "connecting") return "connecting…";
  if (link === "off") return "not connected";
  if (error === "unknown_assistant")
    return "not connected (the relay doesn't know this assistant yet: only the KrewBot Mac app's assistant joins it)";
  // Banned by the relay (design §4): reachable on the home network (or a tailnet) only; not retried.
  if (error === "assistant_banned")
    return "not connected: the relay won't take this assistant (no devices away from home; Tailscale still works)";
  return `not connected${error ? ` (${error})` : ""}, trying again`;
}

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

// The logo renderer's own process (logos.ts): not a command for people, and before anything else loads.
if (command === "render-logo") {
  await (await import("./apps/render-logo.ts")).renderLogoFromStdin(args);
  process.exit(0);
}

// The Mac app at launch in Connect mode (no server runs there): erases the read-only local copy a move to the cloud
// left, once its days are over, as the server's own start does (migration/local-copy.ts). Not a command for people.
if (command === "erase-local-copy") {
  const { eraseExpiredLocalCopy } = await import("./migration/local-copy.ts");
  const { FileSecretStore, KeychainSecretStore, secretKey } = await import("./secrets/secret-store.ts");
  const keychain = (process.env.KREWBOT_SECRETS ?? (process.platform === "darwin" ? "keychain" : "file")) === "keychain";
  const outcome = await eraseExpiredLocalCopy({
    ...dirs,
    secrets: () =>
      keychain ? new KeychainSecretStore() : new FileSecretStore(join(dirs.dataDir, "secrets.json"), secretKey(dirs.dataDir).key),
  });
  console.log(`local copy: ${outcome}`);
  process.exit(0);
}

if (!command) {
  console.log(helpText());
  process.exit(0);
}
if (["help", "--help", "-h"].includes(command)) {
  if (args[0] && !COMMANDS[args[0]]) fail(`Unknown command: ${args[0]}\n\n${helpText()}`, 2);
  console.log(helpText(args[0]));
  process.exit(0);
}
if (command !== "serve" && wantsHelp(args)) {
  console.log(helpText(command));
  process.exit(COMMANDS[command] ? 0 : 2);
}
// The server's refusals are written for people: a command says them as one line, without a stack.
if (command !== "serve") process.on("uncaughtException", (err) => fail(err.message));

switch (command) {
  case "serve": {
    // The Mac app passes its update channel. A build without one (run from source, or one that doesn't update) reads
    // prod's list of models to run on this Mac: the app has none built in.
    process.env.KREWBOT_UPDATE_CHANNEL ||= "prod";
    const options = (standby = false): AppOptions => ({
      ...dirs,
      secrets: (process.env.KREWBOT_SECRETS as "keychain" | "file") ?? (process.platform === "darwin" ? "keychain" : "file"),
      ports: {
        internal: internalPort,
        // Tests only (a second server on one machine): the other listeners' ports.
        ...(process.env.KREWBOT_LAN_PORT ? { lan: Number(process.env.KREWBOT_LAN_PORT) } : {}),
        ...(process.env.KREWBOT_TAILNET_PORT ? { tailnet: Number(process.env.KREWBOT_TAILNET_PORT) } : {}),
      },
      onMac,
      // The one place implementations are chosen. A gateway section in settings.json will pick the
      // gateway's versions here; until then the server is reached directly.
      interfaces: DEFAULT_INTERFACES,
      // The Mac app and Docker start the server again when it exits (restart_server).
      restart: () => process.kill(process.pid, "SIGTERM"),
      tailscaleAuthKey: process.env.TS_AUTHKEY,
      // Tests only: no relay unless settings.json sets one (KREWBOT_DEFAULT_RELAY=""), never the live one.
      ...(process.env.KREWBOT_DEFAULT_RELAY !== undefined ? { defaultRelayUrl: process.env.KREWBOT_DEFAULT_RELAY || null } : {}),
      // Nor the live telemetry ingestor (KREWBOT_DEFAULT_TELEMETRY=""): test traces never reach the team's Langfuse.
      ...(process.env.KREWBOT_DEFAULT_TELEMETRY !== undefined
        ? { defaultTelemetryUrl: process.env.KREWBOT_DEFAULT_TELEMETRY || null }
        : {}),
      // Tests only: send model calls to a fake provider (container/smoke.ts).
      ...(process.env.KREWBOT_MODEL_UPSTREAM ? { modelUpstream: process.env.KREWBOT_MODEL_UPSTREAM } : {}),
      ...(process.env.KREWBOT_ENGINE_USER
        ? {
            engineUser: {
              name: process.env.KREWBOT_ENGINE_USER,
              gid: Number(process.env.KREWBOT_SHARED_GID),
              ...(process.env.KREWBOT_VAULT_CURL ? { curl: process.env.KREWBOT_VAULT_CURL } : {}),
            },
          }
        : {}),
      // A migration target checking its copy: no device listeners besides the internal one.
      ...(standby
        ? { standby: true, ports: { internal: internalPort, lan: null, tailnet: Number(process.env.KREWBOT_TAILNET_PORT ?? 47112) } }
        : {}),
    });
    // A migration target (design §17): take the copy, then start for real. No pairing, no first run. A cloud
    // move's target (the cloud) takes it over the gateway's splice instead, and hands off to the cloud first.
    const move = !onMac && isCloudMoveTarget(dirs.dataDir) ? readMoveFile() : undefined;
    const target = !onMac && (!!move || isTransferTarget(dirs.dataDir));
    const secrets = () => new FileSecretStore(join(dirs.dataDir, "secrets.json"), secretKey(dirs.dataDir).key);
    const app = move
      ? await receiveCloudMove({
          ...dirs,
          move,
          gateway: policyGateway(),
          dataKey: readFileSync(DOCKER_SECRET_PATH, "utf8").trim(),
          generation: readGeneration() ?? 0,
          secrets,
          startApp: (standby) => startApp(options(standby)),
        })
      : target
        ? await receiveTransfer({
            ...dirs,
            code: process.env.KREWBOT_TRANSFER_CODE!,
            ...(process.env.KREWBOT_TRANSFER_PORT ? { port: Number(process.env.KREWBOT_TRANSFER_PORT) } : {}),
            secrets,
            startApp: (standby) => startApp(options(standby)),
          })
        : await startApp(options());
    const stop = async () => {
      await app.stop();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    console.log(`KrewBot is running. Ports: ${JSON.stringify(app.ports)}`);
    if (!onMac && !target) await serverWelcome(app.services, { dataDir: dirs.dataDir });
    break;
  }
  case "pair": {
    // --valid 48h: one code that lasts that long (at most 30 days), printed once; for a QR left with someone who
    // pairs later (an App Review). Nothing waits for it.
    // `--valid 48h` or `--valid=48h`; a bare `--valid` is refused, never a quiet 5-minute code.
    const validAt = args.findIndex((a) => a === "--valid" || a.startsWith("--valid="));
    const valid = validAt < 0 ? undefined : args[validAt]!.startsWith("--valid=") ? args[validAt]!.slice(8) : (args[validAt + 1] ?? "");
    const validMs = valid === undefined ? undefined : parseDuration(valid);
    if (valid !== undefined && (validMs === undefined || validMs < 60_000 || validMs > MAX_PAIRING_VALID_MS))
      fail(`--valid takes a time from 1m to 30d, like 30m, 48h or 7d${valid ? `, not "${valid}"` : ""}`);
    const c = await localClient();
    if ((await c.call("server.info", {})).hosted) fail(HOSTED_PAIR_HERE);
    if (validMs !== undefined) {
      const { link, expiresAt } = await c.call("pairing.create", { validMs }).catch((err: Error) => fail(err.message));
      await printPairing(link, expiresAt);
      console.log("A device pairing by any code (yours included) ends it; on a server with no device paired yet, so does a restart.");
      c.close();
      process.exit(0);
    }
    // At a terminal it stays (UX 11): it says when a device pairs and shows a new code when one expires, a few
    // times; piped (a script, an agent) it prints one code and returns.
    const known = new Set((await c.call("devices.list", {})).devices.map((d) => d.id));
    const paired = c.waitFor(
      (e): e is Extract<EventEnvelope, { type: "device.upserted" }> =>
        e.type === "device.upserted" && !known.has(e.device.id) && !e.device.isHost,
      2 ** 31 - 1,
    );
    for (let shown = 0; ; shown++) {
      // No route away from home yet (2026-11-21): the server says why and what to do.
      const { link, expiresAt } = await c.call("pairing.create", {}).catch((err: Error) => fail(err.message));
      await printPairing(link, expiresAt);
      if (!interactive()) break;
      const expired = new Promise<"expired">((r) => setTimeout(() => r("expired"), Math.max(0, expiresAt - Date.now())));
      const ended = await Promise.race([paired, expired]);
      if (ended !== "expired") {
        console.log(`\n✓ ${ended.device.name} paired.`);
        break;
      }
      if (shown >= PAIR_REFRESHES) {
        console.log("\nThat code expired. For a new one: krewbot pair");
        break;
      }
      console.log("\nThat code expired; here's a new one.\n");
    }
    c.close();
    process.exit(0);
    break;
  }
  case "devices": {
    const c = await localClient();
    if (args[0] === "rm" && args[1]) {
      await c.call("devices.remove", { deviceId: args[1] });
      console.log("Removed.");
    } else {
      const { devices } = await c.call("devices.list", {});
      for (const d of devices) {
        console.log(
          `${d.id}  ${d.name.padEnd(24)} ${d.platform.padEnd(7)} paired ${new Date(d.pairedAt).toLocaleDateString()}${d.isHost ? "  (host)" : ""}${d.connected ? "  connected" : ""}`,
        );
      }
    }
    c.close();
    break;
  }
  case "friends": {
    // Friends (docs/localmuse/friends.md); what each one is shared is in settings.json (friends.sharing.<id>).
    const c = await localClient();
    const id = args[1] ?? "";
    if (args[0] === "invite" && id) {
      const { link, expiresAt } = await c.call("friends.createInvite", { label: args.slice(1).join(" ") });
      console.log(link);
      console.log(`Send it to them; it works once, until ${new Date(expiresAt).toLocaleString()}. Whoever opens it becomes your friend.`);
    } else if (args[0] === "invites") {
      const { invites } = await c.call("friends.invites", {});
      for (const i of invites) console.log(`${i.id}  ${i.label.padEnd(24)} expires ${new Date(i.expiresAt).toLocaleString()}`);
      if (!invites.length) console.log("No open invites.");
    } else if (args[0] === "cancel" && id) {
      await c.call("friends.cancelInvite", { id });
      console.log("Cancelled: that link no longer works.");
    } else if (args[0] === "add" && id) {
      const { friend } = await c.call("friends.useInvite", { link: id });
      console.log(
        friend.status === "friends"
          ? `You and ${friend.name} are friends (${friend.id}). Choose what to share: settings.json, friends.sharing.${friend.id}.`
          : `Couldn't reach ${friend.name}'s assistant yet; it's retried until the invite expires (${friend.id}).`,
      );
    } else if (args[0] === "rename" && id && args[2]) {
      const { friend } = await c.call("friends.rename", { friendId: id, name: args.slice(2).join(" ") });
      console.log(`Renamed to ${friend.name}.`);
    } else if (args[0] === "rm" && id) {
      await c.call("friends.remove", { friendId: id });
      console.log("Removed. They aren't told; only a new invite from you makes you friends again.");
    } else if (args[0] === "log" && id) {
      const { messages } = await c.call("friends.messages", { friendId: id, limit: 200 });
      for (const m of messages)
        console.log(
          `${new Date(m.createdAt).toLocaleString()}  ${m.direction === "in" ? "←" : "→"} ${m.kind.padEnd(7)} ${m.text}${m.delivered ? "" : "  (not delivered yet)"}`,
        );
      if (!messages.length) console.log("Nothing yet.");
    } else {
      const { friends } = await c.call("friends.list", {});
      for (const f of friends)
        console.log(
          `${f.id}  ${f.name.padEnd(24)} ${f.status.padEnd(9)} ${f.sharing.mode ?? "on-request"}${f.theirName !== f.name ? `  (${f.theirName})` : ""}`,
        );
      if (!friends.length) console.log("No friends yet: `krewbot friends invite <name>` makes a link for one.");
    }
    c.close();
    break;
  }
  case "accounts": {
    const c = await localClient();
    if (args[0] === "rm" && args[1]) {
      await c.call("accounts.remove", { id: args[1] });
      console.log("Removed.");
    } else {
      const { accounts } = await c.call("accounts.list", {});
      for (const a of accounts) console.log(`${a.id}  ${a.email.padEnd(32)} ${a.provider.padEnd(10)} ${a.status}`);
      if (!accounts.length) console.log("No accounts.");
    }
    c.close();
    break;
  }
  case "settings": {
    const file = join(dirs.dataDir, "settings.json");
    if (args[0] === "path") {
      console.log(file);
    } else if (args[0] === "schema") {
      console.log(JSON.stringify(SettingsSchema, null, 2));
    } else if (args[0] === "check") {
      if (!existsSync(file)) {
        console.log(`${file} doesn't exist yet: every setting is at its default.`);
        break;
      }
      const errors = checkSettings(readFileSync(file, "utf8"));
      if (errors.length) {
        console.error(`${file} is invalid (the server keeps its last good settings):`);
        for (const e of errors) console.error(`  ${e}`);
        process.exit(1);
      }
      console.log(`${file} is valid.`);
    } else {
      console.error("Usage: krewbot settings path|check|schema");
      process.exit(2);
    }
    break;
  }
  case "secret": {
    const names = ["model-token", "tavily-key", "composio", "metrics-token", "model-server-key", "provider-key"];
    if (args[0] !== "set" || !names.includes(args[1] ?? ""))
      fail(`Usage: krewbot secret set <${names.join("|")}>\n(krewbot secret --help says more)`, 2);
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const prompts: Record<string, string> = {
      "tavily-key": "Tavily key (hidden): ",
      composio: "Composio API key (hidden): ",
      "metrics-token": "Metrics endpoint token (hidden): ",
      "model-server-key": "Model server key (hidden): ",
      "provider-key": "API key (hidden): ",
    };
    if (args[1] === "provider-key" && !flag("--provider"))
      fail("Name the provider: krewbot secret set provider-key --provider <id> (krewbot providers lists them)", 2);
    const value = await readSecret(prompts[args[1]!] ?? "Token or API key (hidden): ");
    if (!value) fail(interactive() ? "Nothing typed; nothing saved." : "Nothing on stdin; nothing saved.", 2);
    const c = await localClient();
    if (args[1] === "tavily-key") {
      await c.call("settings.setSearchKey", { service: "tavily", key: value });
    } else if (args[1] === "metrics-token") {
      await c.call("settings.setMetricsToken", { token: value });
    } else if (args[1] === "composio") {
      await c.call("apps.setComposioKey", { key: value });
    } else if (args[1] === "provider-key") {
      const integration = flag("--provider")!;
      const r = await c.call("settings.integrations.setKey", { integration, key: value });
      if (!r.ok) fail(r.error ?? "The key didn't work.");
      const model = flag("--model") ?? r.model;
      await c.call("settings.setModel", {
        provider: "opencode-integration",
        integration,
        ...(model ? { model } : {}),
        ...(r.fastModel && !flag("--model") ? { fastModel: r.fastModel } : {}),
      });
      console.log(`The key works. Model: ${integration} ${model ?? ""} (of ${r.models.length}: ${r.models.map((m) => m.id).join(", ")}).`);
      console.log("OpenCode keeps the key; it never goes in settings.json.");
      c.close();
      break;
    } else if (args[1] === "model-server-key") {
      const file = join(dirs.dataDir, "settings.json");
      const url = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SettingsData).localModel?.url : undefined;
      if (!url) fail('Set the model server first: "localModel": {"url": "http://…"} in settings.json.', 2);
      await c.call("localModel.setServer", { url, key: value });
    } else {
      const file = join(dirs.dataDir, "settings.json");
      const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SettingsData).model : undefined;
      const target = modelTokenTarget({ saved, provider: flag("--provider"), model: flag("--model"), token: value });
      if ("error" in target) fail(target.error, 2);
      await c.call("settings.setModel", { ...target, token: value });
      if (!saved?.provider || saved.provider !== target.provider) console.log(`Model provider: ${target.provider}.`);
    }
    console.log("Saved (encrypted; it never goes in settings.json).");
    c.close();
    break;
  }
  case "push": {
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    if (args[0] === "set-key") {
      const keyId = flag("--key-id");
      const teamId = flag("--team-id");
      const usage = "Usage: krewbot push set-key --key-id <Key ID> --team-id <Team ID> < AuthKey_XXXXXXXXXX.p8";
      // The flags first: without them, don't sit waiting on a terminal for a key that was never piped in.
      if (!keyId || !teamId) fail(usage, 2);
      if (interactive()) fail(`Pipe the .p8 file in on stdin.\n${usage}`, 2);
      const key = (await new Response(Bun.stdin.stream()).text()).trim();
      if (!key) fail(`Nothing on stdin.\n${usage}`, 2);
      const c = await localClient();
      await c.call("push.setKey", { keyId, teamId, key });
      console.log("Saved (the key is encrypted; only its IDs go in settings.json). Next: krewbot push test");
      c.close();
    } else if (args[0] === "test") {
      const c = await localClient();
      const { sent, errors } = await c.call("push.test", {});
      console.log(`Sent to ${sent} device${sent === 1 ? "" : "s"}.`);
      for (const e of errors) console.error(`  ${e}`);
      c.close();
      if (errors.length) process.exit(1);
    } else if (args[0] === "off") {
      const file = join(dirs.dataDir, "settings.json");
      const push = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SettingsData).push : undefined;
      if (!push) {
        console.log("Push is already off.");
        break;
      }
      const c = await localClient();
      await c.call("push.setKey", { keyId: push.keyId, teamId: push.teamId });
      console.log("Push is off; the key is deleted.");
      c.close();
    } else {
      console.error("Usage: krewbot push set-key --key-id <id> --team-id <id> < key.p8 | push test | push off");
      process.exit(2);
    }
    break;
  }
  case "relay": {
    const c = await localClient();
    if (args[0] === "status" || !args[0]) {
      const s = await c.call("relay.status", {});
      console.log(`This assistant's ID: ${s.aid}`);
      console.log(s.url ? `Relay ${s.url}: ${linkWords(s.link, s.linkError)}` : 'The relay is off (relay.url is "" in settings.json).');
      console.log(
        s.hosted
          ? "Registered by the gateway that hosts it"
          : s.registeredBy
            ? "Registered by the Mac running it (DeviceCheck)"
            : s.byDevice
              ? "Joining by the Mac running it (DeviceCheck), by itself"
              : "Not on the relay: only assistants in the KrewBot Mac app (and hosted ones) are. Devices pair and connect over Tailscale.",
      );
      if (s.attest) console.log(`Attestation: ${s.attest.kind}, until ${new Date(s.attest.exp * 1000).toISOString()}`);
      if (s.retry?.error === "device_banned")
        console.log(`This Mac is banned from the relay. To have it reviewed, send this assistant's ID (${s.aid}) to ${SUPPORT_CONTACT}.`);
      else if (s.retry)
        console.log(`Last try failed (${s.retry.error}); trying again by itself at ${new Date(s.retry.at * 1000).toISOString()}`);
    } else {
      console.error("Usage: krewbot relay status");
      process.exit(2);
    }
    c.close();
    break;
  }
  case "account": {
    if (args[0] !== "status" && args[0] !== undefined) {
      console.error("Usage: krewbot account status");
      process.exit(2);
    }
    const c = await localClient();
    const s = await c.call("account.status", {});
    const when = (at?: number) => (at ? new Date(at * 1000).toISOString() : "never");
    if (s.owner) console.log(`Owner's account: ${s.owner.oh} (set by the gateway); automatic join ${s.owner.autoJoin ? "on" : "off"}`);
    // Only a hosted assistant is on an account; a self-hosted one's devices pair by code, all equal.
    else console.log("Not on an account: devices pair with a code (krewbot pair).");
    for (const g of s.guests) console.log(`A guest's Apple account ${g.oh.slice(0, 8)}… since ${when(g.grantedAt)}`);
    for (const d of s.devices)
      console.log(
        `  ${d.name}: ${d.joinedVia === "invite" ? (d.oh === s.owner?.oh ? "invite, owner" : "invite, guest") : "signed in with Apple"} (${d.oh.slice(0, 8)}…)`,
      );
    for (const l of s.log) console.log(`Account log ${l.oh.slice(0, 8)}…: last read ${when(l.syncedAt)}`);
    if (s.removed) console.log(`${s.removed} removed device key(s) remembered`);
    c.close();
    break;
  }
  case "status": {
    const c = await localClient();
    const info = await c.call("server.info", {});
    const { accounts } = await c.call("accounts.list", {});
    const { devices } = await c.call("devices.list", {});
    const line = (ok: boolean, text: string) => console.log(`${ok ? "ok  " : "todo"}  ${text}`);
    console.log(`${info.assistantName} ${info.version}, settings in ${join(dirs.dataDir, "settings.json")}\n`);
    line(
      !!info.model.provider && info.model.status !== "needs_replacing",
      `model: ${info.model.provider ?? "none"}${info.model.model ? ` (${info.model.model})` : ""}, ${info.model.status}`,
    );
    // Optional: never a todo.
    if (info.passcode.set) line(true, "passcode set");
    else console.log("      passcode: none (optional: krewbot passcode set)");
    line(info.setupDone, info.setupDone ? "first run finished" : "first run not finished: krewbot finish-setup");
    const relay = await c.call("relay.status", {});
    const linkWord = linkWords(relay.link, relay.linkError);
    line(
      relay.link === "ready",
      !relay.url
        ? 'relay: off (relay.url is "" in settings.json)'
        : relay.hosted || relay.registeredBy
          ? `relay: registered${relay.registeredBy ? " by this Mac" : " by the hosting gateway"}, ${linkWord}`
          : "relay: off (only the KrewBot Mac app's assistants use it), so devices pair and connect over Tailscale",
    );
    // Optional (decisions of 2026-11-12): shown only when the built-in node is on, or the Mac's own carries it.
    if (info.tailscale.enabled || info.tailscale.via === "system")
      line(
        info.tailscale.state === "running",
        `tailscale: ${info.tailscale.state}${info.tailscale.via === "system" ? ` via the Tailscale app (${info.tailscale.address})` : info.tailscale.dnsName ? ` as ${info.tailscale.dnsName}` : info.tailscale.loginUrl ? `, sign in at ${info.tailscale.loginUrl}` : ""}`,
      );
    // The pairing rule (no code that works on the home network only): a device gets in through the relay or a tailnet
    // name. Until then the addresses are no way in (in Docker, the container's own, which only its host reaches).
    // Hosted: its devices join from the KrewBot account, never by these addresses.
    const way =
      info.hosted || (!!relay.url && !!relay.registeredBy) || info.addresses.some((a) => URL.parse(a)?.hostname.endsWith(".ts.net"));
    line(
      info.addresses.length > 0 && way,
      `reachable at: ${info.addresses.join(", ") || "nowhere yet"}${info.addresses.length && !way ? " (no device can pair through these yet: krewbot pair says what's missing)" : ""}`,
    );
    const phones = devices.filter((d) => !d.isHost);
    const addOne = info.hosted ? "add one from your KrewBot account" : "krewbot pair";
    line(phones.length > 0, `paired devices: ${phones.map((d) => d.name).join(", ") || `none (${addOne})`}`);
    console.log(`      accounts: ${accounts.map((a) => `${a.provider} ${a.email}`).join(", ") || "none"}`);
    console.log(`      web search: ${info.webSearch.service ?? "none"}`);
    c.close();
    break;
  }
  case "connect-mail": {
    const email = args[0];
    const flag = (name: string) => {
      const i = args.indexOf(`--${name}`);
      return i > 0 ? args[i + 1] : undefined;
    };
    const server = (v: string | undefined) => {
      const m = v?.match(/^([\w.-]+):(\d+)$/);
      return m ? { host: m[1]!, port: Number(m[2]), secure: [993, 465].includes(Number(m[2])) } : undefined;
    };
    const preset = flag("preset");
    const imap = server(flag("imap"));
    const smtp = server(flag("smtp"));
    if (!email?.includes("@") || (preset ? !["icloud", "yahoo"].includes(preset) : !imap || !smtp)) {
      console.error(
        "Usage: krewbot connect-mail <email> --preset icloud|yahoo\n       krewbot connect-mail <email> --imap host:993 --smtp host:465 [--caldav https://…] [--username name]\nIt asks for the app-specific password; piped, it reads it from stdin.",
      );
      process.exit(2);
    }
    const password = await readSecret(`App-specific password for ${email} (hidden): `);
    if (!password) fail(interactive() ? "No password typed; nothing connected." : "Pipe the app-specific password in on stdin.", 2);
    const c = await localClient();
    const caldav = flag("caldav");
    const { account } = await c.call("accounts.connectMail", {
      email,
      password,
      ...(preset ? { preset: preset as "icloud" | "yahoo" } : { servers: { imap: imap!, smtp: smtp!, ...(caldav ? { caldav } : {}) } }),
      ...(flag("username") ? { username: flag("username") } : {}),
    });
    console.log(`Connected ${account.email}.`);
    c.close();
    break;
  }
  case "passcode": {
    const c = await localClient();
    if (args[0] === "set") {
      const info = await c.call("server.info", {});
      if (info.passcode.set) fail("A passcode is set already. Change it in the app, or forget it first: krewbot passcode reset");
      const code = await readSecret("New passcode, 4 digits (hidden): ");
      if (!/^\d{4}$/.test(code)) fail("The passcode is 4 digits.", 2);
      if (interactive() && (await readSecret("Again, to be sure (hidden): ")) !== code) fail("The two didn't match; nothing changed.", 2);
      await c.call("passcode.set", { code });
      console.log("Passcode set.");
    } else if (args[0] === "reset") {
      await c.call("passcode.reset", {});
      console.log("The passcode is forgotten; every device was told. Set a new one: krewbot passcode set");
    } else {
      console.error("Usage: krewbot passcode set   (asks for 4 digits; piped, reads them from stdin)\n       krewbot passcode reset");
      process.exit(2);
    }
    c.close();
    break;
  }
  case "name": {
    // The container's first setup offers this in its log; Settings → Assistant does the same in the apps.
    const c = await localClient();
    if (args[0] === "--another") {
      const { assistantName: now } = await c.call("server.info", {});
      const { name } = await c.call("settings.suggestAssistantName", { avoid: [now] });
      await c.call("settings.setAssistantName", { name });
      console.log(`Your assistant is now called ${name}. Another: krewbot name --another`);
    } else if (args.length) {
      const name = args.join(" ").trim();
      if (!name || name.length > 60) fail("A name is 1 to 60 characters.", 2);
      await c.call("settings.setAssistantName", { name });
      console.log(`Your assistant is now called ${name}.`);
    } else {
      console.log((await c.call("server.info", {})).assistantName);
    }
    c.close();
    break;
  }
  case "start-fresh": {
    const c = await localClient();
    await c.call("chats.startFresh", {});
    console.log("Started fresh: the assistant no longer has the main chat in mind. Its messages stay.");
    c.close();
    break;
  }
  case "sign-in": {
    // A plan has no token to paste: OpenCode's sign-in (ChatGPT's device code), finished on any device's browser.
    // A Claude plan's token is pasted: krewbot secret set model-token.
    if (!args[0] || args[0] === "claude")
      fail("Usage: krewbot sign-in chatgpt|<provider> [--method <id>] (krewbot providers lists them)", 2);
    const chatgpt = args[0] === "chatgpt";
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : undefined;
    const c = await localClient();
    const started = await c.call(
      "settings.signIn.start",
      chatgpt
        ? { provider: "chatgpt-subscription", here: false }
        : { provider: "opencode-integration", integration: args[0], here: false, ...(method ? { method } : {}) },
    );
    let state = started.state;
    const name = chatgpt ? "ChatGPT" : args[0];
    if (state.phase === "waiting") {
      console.log(
        `Open ${state.url} on any device and sign in to ${name}${state.userCode ? `, then enter the code ${state.userCode}` : ""}.`,
      );
      if (state.canPasteCode && interactive()) {
        const code = await readSecret("If the page shows a code, paste it here (or just wait): ");
        if (code) state = (await c.call("settings.signIn.code", { id: started.id, code })).state;
      }
      console.log("Waiting (up to 15 minutes)…");
    }
    while (state.phase === "waiting") {
      await Bun.sleep(1000);
      state = (await c.call("settings.signIn.status", { id: started.id })).state;
    }
    c.close();
    if (state.phase === "failed") fail(state.error);
    console.log(`Signed in: the model is your ${chatgpt ? "ChatGPT plan" : `${name} plan`}${state.model ? ` (${state.model})` : ""}.`);
    break;
  }
  case "providers": {
    const c = await localClient();
    const { integrations } = await c.call("settings.integrations.list", {});
    c.close();
    const text = args[0]?.toLowerCase();
    const shown = integrations.filter((i) => !text || i.id.includes(text) || i.name.toLowerCase().includes(text));
    for (const i of shown) {
      const how = i.builtIn ? `built in: ${i.builtIn}` : i.kind === "plan" ? `plan: krewbot sign-in ${i.id}` : "key";
      console.log(
        `${i.id.padEnd(28)} ${i.name.slice(0, 36).padEnd(36)} ${how}${i.connected ? " (connected)" : ""}${i.keyUrl ? `  ${i.keyUrl}` : ""}`,
      );
    }
    if (!shown.length) console.log("None.");
    break;
  }
  case "finish-setup": {
    const c = await localClient();
    await c.call("setup.finish", {});
    console.log("Set up: the model answered, and the assistant greeted you in the main chat.");
    c.close();
    break;
  }
  default:
    console.error(`Unknown command: ${command}\n\n${helpText()}`);
    process.exit(2);
}
