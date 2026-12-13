// What a server without a Mac (the container, a VPS) prints at start (design §4, decisions of 2026-11-07 and
// 2026-11-12): the QR as text with the krewbot://pair link under it. Such a server is off the relay:
// devices reach it on the home network or over Tailscale. The first code lasts 24 hours; each
// start with no device paired drops the open codes and prints a fresh one, and so does `krewbot pair`.
import { statSync } from "node:fs";
import { dirname } from "node:path";
import QR from "qrcode";
import type { Services } from "../app.ts";

const say = (s = "") => process.stdout.write(`${s}\n`);

/** The QR (as terminal text) and the link, for a phone to scan or a Mac to click or paste. */
export async function printPairing(link: string, expiresAt: number): Promise<void> {
  say(await QR.toString(link, { type: "terminal", small: true }));
  say("Scan this with the KrewBot app on your iPhone, or open this link on your Mac (⌘-click, or paste it");
  say("into KrewBot → Connect to a server):");
  say();
  say(link);
  say();
  say(`It works once, until ${untilWithZone(expiresAt)}.`);
}

/** "30m", "48h", "7d" → ms; undefined when it isn't one. */
export function parseDuration(text: string): number | undefined {
  const m = /^(\d+)([mhd])$/.exec(text.trim());
  if (!m) return undefined;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"];
}

/** How long a server's first-run code (and its relay ticket) lasts. */
export const FIRST_RUN_CODE_MS = 24 * 3_600_000;

/**
 * A time with its zone ("3:04 PM UTC"), and its date when that isn't today ("Nov 14, 3:04 PM UTC"): a
 * container's clock is often UTC, not the reader's.
 */
export function untilWithZone(at: number, timeZone?: string, now = Date.now()): string {
  const zone = timeZone ? { timeZone } : {};
  const day = (t: number) => new Date(t).toLocaleDateString("en-US", zone);
  const time = new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZoneName: "short", ...zone });
  // Date and time apart: how ICU joins them ("Nov 12 at 3:04 PM" or "Nov 12, 3:04 PM") differs by version.
  if (day(at) === day(now)) return time;
  return `${new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", ...zone })} at ${time}`;
}

/** The container image's data folder (container/Dockerfile); elsewhere a plain folder is fine. */
export const CONTAINER_DATA_DIR = "/data";

/** Whether the data folder is a mounted volume (otherwise it's lost when the container is replaced). */
export function isMounted(dir: string): boolean {
  try {
    return statSync(dir).dev !== statSync(dirname(dir)).dev;
  } catch {
    return false;
  }
}

export async function serverWelcome(
  s: Services,
  opts: {
    dataDir: string;
    sleep?: (ms: number) => Promise<void>;
    containerDataDir?: string;
  },
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const inContainer = opts.dataDir === (opts.containerDataDir ?? CONTAINER_DATA_DIR);
  // Devices sign in through a gateway here, or it's hosted (its devices sign in with Apple):
  // there's nothing to pair at its terminal.
  if (!s.reach.pairing || !s.devices.pairingOn || s.info().hosted) return;
  if (inContainer && !isMounted(opts.dataDir)) {
    say(`Warning: ${opts.dataDir} isn't a mounted volume, so everything is lost when this container is replaced.`);
    say(`Run it with -v krewbot:${opts.dataDir}.`);
    say();
  }
  // When Tailscale is turned on (tailscale.enabled, or TS_AUTHKEY), say where it stands; its sign-in never holds up
  // the QR.
  let ts = s.info().tailscale;
  // Its sign-in link comes a moment after it first says needs_login: wait for that too (up to 15 s in all).
  for (let i = 0; i < 30 && ts.enabled && (ts.state === "starting" || (ts.state === "needs_login" && !ts.loginUrl)); i++) {
    await sleep(500);
    ts = s.info().tailscale;
  }
  if (ts.enabled) {
    if (ts.state === "running") say(`On your tailnet as ${ts.dnsName ?? ts.address}.`);
    else if (ts.state === "needs_login" && ts.loginUrl) {
      // Optional while the relay (or pairing.localOnly) is another way to a code; with neither it's the only one.
      say(
        s.relayRoute() || !s.pairingNeedsRoute()
          ? "To also reach this server over your own tailnet (optional), sign in to Tailscale:"
          : "To add devices, sign in to Tailscale (it's the way in):",
      );
      say(`  ${ts.loginUrl}`);
    } else if (ts.state === "error") say(`Tailscale isn't working: ${ts.error}.`);
    say();
  }

  const paired = s.devices.list().filter((d) => !d.isHost).length;
  if (paired === 0) {
    // The container's first setup shows the generated name, and how to keep, change or redraw it.
    const cli = `${inContainer ? "docker exec <container> " : ""}krewbot name`;
    say(`Your assistant is called ${s.settings.assistantName}. To rename it: ${cli} <name>; for another suggestion: ${cli} --another.`);
    say("(Or rename it later in the app: Settings.)");
    say();
    // A fresh code on every start until a device pairs; the ones printed before stop working.
    s.devices.dropOpenCodes();
    // No code that works on the home network only (2026-11-21): it waits for the relay or a tailnet.
    const noRoute = s.pairingNeedsRoute();
    if (noRoute) {
      const cli = `${inContainer ? "docker exec <container> " : ""}krewbot`;
      if (ts.enabled && (ts.state === "needs_login" || ts.state === "starting")) {
        // Its tailnet is on the way: the code comes once it's up (no code that works at home only).
        say("No pairing code yet: one now would only work on the home network.");
        const shown = ts.state === "needs_login" && ts.loginUrl;
        say(
          `Once Tailscale is ${ts.state === "starting" ? "up" : `signed in${shown ? " (the link above)" : ""}`}, add a device with: ${cli} pair`,
        );
      } else {
        say(noRoute);
        say(`Then add a device with: ${cli} pair`);
      }
      return;
    }
    const { code, expiresAt } = await s.devices.createPairingCode(undefined, FIRST_RUN_CODE_MS);
    await printPairing(await s.pairingLink(code, expiresAt), expiresAt);
  } else {
    say(`${paired} device${paired === 1 ? "" : "s"} paired. To add another, run: krewbot pair`);
    if (inContainer) say("(in the container: docker exec <container> krewbot pair)");
  }
}
