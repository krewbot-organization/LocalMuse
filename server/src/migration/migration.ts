// The source side of a live migration, Mac → container (design §17, decisions of 2026-11-08). The agent
// starts it with one plan-level approval; this sets up the target over SSH (Docker, the image, a
// container started as a transfer target), copies everything through an SSH tunnel while you keep
// working, and has the target check itself. The handoff (a second approval) freezes turns for a few
// seconds, sends a fresh database snapshot and the files that changed, and moves the devices over through the
// relay (decided 2026-11-12, no Tailscale needed): this server lets go of its relay link, the new one links
// with the same key (it moved with the secrets), and the relay routes the devices' aid to it.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { SCHEMA, kvGet, kvSet } from "../db/database.ts";
import { encodePairingLink, type PairingPayload } from "../protocol/http.ts";
import type { MigrationStatus } from "../protocol/models.ts";
import type { Services } from "../app.ts";
import { isAppItem, type SecretStore } from "../secrets/secret-store.ts";
import { AREAS, areaRoots, describe, folderBytes, snapshotDb, tableCounts, type Area, type FileEntry, type Manifest } from "./manifest.ts";
import { Ssh, type Tunnel } from "./ssh.ts";
import type { Check } from "./diagnostics.ts";
import { DONE_MARKER, type ReceiverState } from "./receiver.ts";
import { TICKET_SECONDS } from "../relay/gate.ts";
import type { MaxDevices } from "../protocol/models.ts";

/** What migration.cloud.start and .cancel answer: the status, and a signed move request for the app to send. */
export type CloudMoveStep = { status: MigrationStatus; send?: { move: string; key: JWK } };
import type { Identity } from "../relay/signed.ts";
import type { JWK } from "jose";
import { Channel, spliceUrl } from "../move/channel.ts";
import {
  MoveRequests,
  REFUSALS,
  checkTicket,
  moveStatus,
  preChecks,
  sizeCheck,
  type MoveAnswer,
  type MoveLimits,
  type MoveSize,
  type Pending,
  type Ticket,
} from "../move/cloud.ts";
import { systemBin } from "../core/system-bin.ts";
import { VERSION } from "../core/version.ts";

const log = logger("migration");
const IMAGE_REPO = "ghcr.io/krewbot-organization/krewbot";
/**
 * The image a move starts on the new server: the release this KrewBot runs (each release's image is tagged with its
 * version), so the new server runs the same code and schema as this one and follows the same channel; :edge only for
 * a build that isn't a release. KREWBOT_IMAGE overrides it.
 */
export function moveImage(version = VERSION): string {
  return `${IMAGE_REPO}:${/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version) ? version : "edge"}`;
}
/** Why the image's download failed, for the person: refused (not published, or not there) is said plainly. */
export function pullFailText(stderr: string): string {
  return /denied|unauthorized|authentication|manifest unknown/i.test(stderr)
    ? IMAGE_UNAVAILABLE
    : `Downloading the image: ${stderr.trim().slice(-400)}`;
}
/** What a move says when the new server can't download the image: the image isn't published for it to download. */
export const IMAGE_UNAVAILABLE =
  "The KrewBot server image can't be downloaded yet, so moving to your own server isn't available. Nothing was moved: your assistant stays here, unchanged";
/** The target container's transfer port, published on the VPS's loopback only (reached through the tunnel). */
export const TARGET_TRANSFER_PORT = 47199;
export const MOVED_KEY = "migration.moved";
/** A move to the cloud waiting for or holding an admin's approval: `requested` or `approved`. */
const CLOUD_KEY = "migration.cloud";
/** The cloud move's secrets: a waiting request's reader, and the started attempt's one-time key (its invite). */
const CLOUD_SECRET = "cloud-move";
/** What the move screen and the agent call the cloud as a target. */
export const CLOUD_TARGET = "KrewBot cloud";
/**
 * No move key ID (settings.json cloud.moveKeyIds, else DEFAULT_MOVE_KEY_IDS, which is empty: moves to the cloud are
 * off unless settings.json names the key): a move can't check the cloud's ticket, so it doesn't start.
 */
export const NO_MOVE_KEY =
  "This KrewBot doesn't know the KrewBot cloud's move key (cloud.moveKeyIds in settings.json), so it can't move to the cloud";
/** How long the Mac's local copy is kept after a move to the cloud. */
export const LOCAL_COPY_DAYS = 7;
/** What a turn on the read-only local copy is told. */
export const LOCAL_COPY_TEXT = "This is the read-only copy left on this Mac: your assistant moved to the cloud.";
const TRY_LATER = "The KrewBot cloud didn't answer. Try again in a few minutes.";
/** How often a waiting move request is asked about. */
const POLL_MS = 30_000;
/** How long the Mac keeps dialing the splice while the target boots. */
const DIAL_MS = 5 * 60_000;
/** Set once a handoff finished: this server no longer links to the relay (the new one holds the aid). */
export function hasMoved(db: Services["db"]): boolean {
  return kvGet(db, MOVED_KEY) !== undefined;
}
export const FROZEN_TEXT = "KrewBot is moving to its new server. Try again in a minute.";
/** The same, while it moves to the cloud (the person never sees a server there). */
export const CLOUD_FROZEN_TEXT = "Your assistant is moving to the cloud. Try again in a minute.";

/**
 * What the move screen says when a move to the cloud fails (consumer transparency: no internals; the raw reason
 * goes to the log). The SSH move keeps its detailed texts: the agent and a self-hoster read them.
 */
export const CLOUD_FAILED = {
  generic: "The move stopped before switching. Nothing changed. Try again.",
  network: "Your Mac lost its connection during the move. Nothing changed. Try again.",
  update: "This version of KrewBot can't move to the cloud. Update KrewBot, then try again.",
  running: "A move is already running.",
  outdated: "The cloud isn't up to date with this Mac's KrewBot yet. Nothing changed. Try again later.",
} as const;

/** The Mac couldn't reach the move's other end (the splice, the channel). */
class LostConnection extends Error {}
/** This KrewBot can't check the cloud's ticket (no or an old move key): only an update helps. */
class CantCheckTicket extends Error {}
/** The target runs an older KrewBot than this one: it couldn't open this database. */
class TargetTooOld extends Error {}
/** The person cancelled the running attempt: not a failure. */
class Stopped extends Error {}

/** A failure of a move to the cloud, in the person's words. */
export function cloudFailText(err: unknown): string {
  if (err instanceof CantCheckTicket) return CLOUD_FAILED.update;
  const msg = err instanceof Error ? err.message : String(err);
  // A target from before it told its schema refuses the copy at its check, in its database's own words.
  if (err instanceof TargetTooOld || /from a newer KrewBot/.test(msg)) return CLOUD_FAILED.outdated;
  if (err instanceof LostConnection || /^the move's connection/i.test(msg)) return CLOUD_FAILED.network;
  return CLOUD_FAILED.generic;
}

export interface TargetFacts {
  reachable: boolean;
  error?: string;
  os?: string;
  arch?: string;
  root?: boolean;
  /** Passwordless sudo works (or it's root): the plan can install and run things. */
  sudo?: boolean;
  docker?: boolean;
  existingContainer?: boolean;
  freeGb?: number;
}

export interface MigrationOptions {
  services: Services;
  secrets: SecretStore;
  image?: string;
  /** Tests: a fake ssh, and the target's transfer port on its loopback. */
  sshBin?: string;
  targetPort?: number;
  /** The check finished (ready or failed): the agent tells the user what's next. */
  checked(status: MigrationStatus): void;
  /** The cloud move: this assistant's key, the accounts service, the pinned move-ticket key's ID. */
  identity?: Identity;
  cloud?: () => string | undefined;
  /** The pinned move key IDs (any one signs a valid ticket); empty when none. */
  moveKeyIds?: () => readonly string[];
  /** The relay's device cap as it told it on the link; none while the cap is paused. */
  relayCap?: () => MaxDevices | undefined;
  fetch?: typeof fetch;
  /** Tests: how often a waiting request is asked about. */
  pollMs?: number;
  /** Tests: where the copy's temp folder goes (the system's temp folder otherwise). */
  tmpDir?: string;
}

/** A transfer receiver reached some way: through the SSH tunnel, or end to end through the gateway's splice. */
interface Transport {
  request(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: Uint8Array | Blob | ReadableStream<Uint8Array>,
  ): Promise<{ status: number; text: string }>;
  close(): void;
}

interface Moved {
  /** The new server's direct addresses: none (devices go through the relay, and learn direct ones there). */
  addresses: string[];
  fingerprint: string;
  /**
   * The new server's SSH target (user@host or a ~/.ssh/config name; the keys stay in ~/.ssh) and the aid: so
   * this Mac can still get a fresh pairing link from it after this server restarts (decided 2026-11-13).
   */
  target?: string;
  aid?: string;
  /**
   * Moved to the cloud: the move, and when (the local copy is kept LOCAL_COPY_DAYS from then); and how this Mac
   * joins it through the owner's account (the cloud's protocol): the assistant's key and relay, and the account.
   */
  cloud?: { moveId: string; gateway: string; at: number; key?: JWK; relayUrl?: string; oh?: string };
}

/** When this server's assistant moved to the cloud, if it did: it's a read-only local copy from then. */
export function cloudMovedAt(db: Services["db"]): number | undefined {
  const raw = kvGet(db, MOVED_KEY);
  return raw ? (JSON.parse(raw) as Moved).cloud?.at : undefined;
}

export class Migration {
  private st: MigrationStatus = { phase: "idle", checks: [] };
  private ssh?: Ssh;
  private tunnel?: Tunnel;
  private transport?: Transport;
  /** The running cloud attempt: its ticket and the one-time key its invite comes back to. */
  private cloudRun?: { ticket: Ticket; key: JWK };
  /** The Mac app's KrewBot account (its hash) the move to the cloud is for: given with each start. */
  private moveOh?: string;
  /**
   * The move request given to the app to send (it holds the account token): the one-time key its answer is
   * opened with, and whether it's an abort. The newest only; in memory (a restart asks again from the Mac).
   */
  private outgoing?: { privateJwk: JWK; abort: boolean };
  private pollTimer?: ReturnType<typeof setTimeout>;
  private code = "";
  private sent: Record<Area, FileEntry[]> = { data: [], user: [], history: [] };
  /**
   * The pairing link for this Mac's own device on the new server (a relay ticket, minted before the final copy
   * so it's in the copied database), and when it runs out. In memory only: it carries the ticket's secret. It's
   * what's left when the new server can't be asked for a fresh one.
   */
  private macPairing?: { link: string; until: number };
  /** The assistant's ID on the relay: a fresh link from the new server must name it. */
  private aid?: string;

  constructor(private readonly o: MigrationOptions) {
    // A move to the cloud waiting for an admin, or approved, survives a restart; a running attempt doesn't (the cloud
    // ends it at its expiry, or when the next one starts).
    const moved = this.moved()?.cloud;
    if (moved)
      this.st = { phase: "moved", target: CLOUD_TARGET, checks: [], detail: "Your assistant runs in the cloud now", movedAt: moved.at };
    const cloud = kvGet(o.services.db, CLOUD_KEY);
    if (cloud && !moved) {
      const c = JSON.parse(cloud) as { phase: "requested" | "approved" };
      this.st = { phase: c.phase, target: CLOUD_TARGET, checks: [], detail: c.phase === "requested" ? WAITING : APPROVED };
      if (c.phase === "requested") this.schedulePoll();
    }
  }

  private get requests(): MoveRequests {
    if (!this.o.identity) throw new Error("Moving to the cloud isn't available here");
    return new MoveRequests({ identity: this.o.identity, cloud: () => this.o.cloud?.(), fetch: this.o.fetch });
  }

  status(): MigrationStatus {
    return { ...this.st, checks: [...this.st.checks] };
  }

  /** Set once the handoff is done: where the devices go now. */
  moved(): Moved | undefined {
    const raw = kvGet(this.o.services.db, MOVED_KEY);
    return raw ? (JSON.parse(raw) as Moved) : undefined;
  }

  /**
   * The link that pairs this Mac with the new server through the relay, after a handoff in this run ("ask
   * the new server"). While the move's SSH access lasts, each call gets a fresh one from the new server itself
   * (`krewbot pair` in its container, as one would by hand), with its direct addresses taken out: relay only,
   * like the move's own. Without it, the one minted before the final copy while it lasts; then an error.
   */
  async macLink(): Promise<string> {
    const moved = this.moved();
    if (!moved) throw new Error("No move has finished");
    if (moved.cloud) throw new Error("In the cloud this Mac joins through your KrewBot account (macJoin)");
    // After a restart: back to the new server over SSH, from the saved move.
    if (!this.ssh && moved.target) this.ssh = new Ssh(moved.target, this.o.sshBin);
    this.aid ??= moved.aid;
    let why = "";
    if (this.ssh && this.aid) {
      try {
        return await this.freshMacLink(this.aid);
      } catch (err) {
        // Never the command's output: it may hold a link, and a link holds a secret.
        why = err instanceof Error ? err.message : String(err);
        log.warn("couldn't get a pairing link from the new server", { error: why });
      }
    }
    if (this.macPairing && Date.now() < this.macPairing.until) return this.macPairing.link;
    throw new Error(
      `${why ? `The new server didn't give a pairing link for this Mac (${why}), and the` : "The"} one from the move ` +
        `${this.macPairing ? "ran out" : "went with the restart"}: pair this Mac from the new server (krewbot pair there)`,
    );
  }

  /** A new pairing link from the new server, over the move's SSH: its own add-device command, made relay only. */
  private async freshMacLink(aid: string): Promise<string> {
    const r = await this.ssh!.run(`${this.sudo} $S docker exec krewbot krewbot pair`);
    if (r.code !== 0) throw new Error(`krewbot pair: ${redactLinks(r.stderr).trim().slice(-300) || `exited ${r.code}`}`);
    const link = r.stdout.match(/^krewbot:\/\/pair\?\S+$/m)?.[0];
    if (!link) throw new Error("krewbot pair printed no link");
    return relayOnly(link, aid);
  }

  /** The devices are moved through the relay: this server must be registered with one. */
  /**
   * In the cloud this Mac comes back through the owner's KrewBot account (replacing the old
   * invite): where it joins, with its own Apple sign-in and chain. Undefined unless the move went to the cloud.
   */
  macJoin(): { aid: string; key: JWK; relayUrl: string; oh: string } | undefined {
    const c = this.moved()?.cloud;
    const aid = this.moved()?.aid;
    return c?.key && c.relayUrl && c.oh && aid ? { aid, key: c.key, relayUrl: c.relayUrl, oh: c.oh } : undefined;
  }

  /**
   * The cloud places the moved assistant on the KrewBot account that asks, and this Mac joins it
   * as one of that account's devices: the Mac app must be signed in with Apple, and says which account (`oh`). A
   * self-hosted assistant isn't bound to an account any more, so the account comes with the request.
   */
  private accountCheck(): Check {
    if (!this.moveOh)
      return {
        name: "Account",
        ok: false,
        detail: "Sign in with Apple on this Mac first (Settings → Account), so it can reach your assistant in the cloud. Then try again.",
      };
    return { name: "Account", ok: true, detail: "On your KrewBot account" };
  }

  private relayCheck(cloud = false): Check {
    const route = this.o.services.relayRoute();
    if (!route)
      return {
        name: "Relay",
        ok: false,
        // The move to the cloud is the person's, in the app: the setting to turn on, not the CLI.
        detail: cloud
          ? "Your assistant isn't set up to be reached away from home yet. Turn it on in Settings → Connections → Away from home, then try again."
          : "This assistant isn't on the relay, which is how your devices follow it: only the KrewBot Mac app's assistant is",
      };
    return { name: "Relay", ok: true, detail: `${new URL(route.url).host}, registered` };
  }

  /** Devices that don't have the relay route yet can't follow; they get it the next time they connect here. */
  private devicesCheck(): Check {
    const behind = this.o.services.devices.list().filter((d) => !d.isHost && !d.relay);
    return {
      name: "Devices",
      ok: true,
      detail: behind.length
        ? `Not on the relay yet: ${behind.map((d) => d.name).join(", ")}. Open KrewBot on each before switching over (it gets the relay route by itself), or pair it again afterwards`
        : "All of them can follow through the relay",
    };
  }

  private get image(): string {
    const image = this.o.image ?? process.env.KREWBOT_IMAGE ?? moveImage();
    // It goes into a shell command on the target.
    if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(image)) throw new Error(`Not an image name: ${image}`);
    return image;
  }

  private set(patch: Partial<MigrationStatus>) {
    this.st = { ...this.st, ...patch };
    // The Mac's and the iPhone's move screens follow it live.
    this.o.services.events.publish({ type: "migration.updated", status: this.status() });
  }

  private get isCloud(): boolean {
    return this.st.target === CLOUD_TARGET;
  }

  // ---- the move to the cloud ----

  /**
   * "Move to the cloud" on the Mac, and "Start the move" once approved (one method: the cloud knows which). The
   * pre-checks first; then a move request, signed by this assistant's key, for the app to send with its account
   * token (the token never comes here) and answer with cloudAnswered. The first waits for an admin; with the
   * approval kept, it starts an attempt at once.
   */
  async cloudStart(maxDevices: MaxDevices, oh?: string, storageQuotaBytes?: number): Promise<CloudMoveStep> {
    if (this.moved()) throw new Error("Your assistant has moved already.");
    this.moveOh = oh;
    // Without the move key's ID no ticket can be checked: said before an admin is asked, not after the approval.
    if (!this.o.moveKeyIds?.().length) {
      log.warn(NO_MOVE_KEY);
      throw new Error(CLOUD_FAILED.update);
    }
    if (!["idle", "failed", "requested", "approved"].includes(this.st.phase)) throw new Error(CLOUD_FAILED.running);
    if (this.st.phase === "requested") return { status: this.status() };
    const s = this.o.services;
    const checks = [
      this.relayCheck(true),
      this.accountCheck(),
      ...preChecks({
        devices: s.devices.list(),
        maxDevices,
        schedules: s.schedules.list(),
        skills: s.skills.list(),
        capEnforced: this.o.relayCap?.() !== undefined,
        size: this.moveSize(this.approvedLimits(), storageQuotaBytes),
      }),
    ];
    const approved = kvGet(s.db, CLOUD_KEY) !== undefined;
    if (checks.some((c) => !c.ok)) {
      this.set({ phase: "failed", target: CLOUD_TARGET, checks, detail: "Fix these first, then try again." });
      return { status: this.status() };
    }
    this.set({ target: CLOUD_TARGET, checks, detail: approved ? "Starting the move" : "Asking for approval" });
    return { status: this.status(), send: await this.outgoingRequest(false) };
  }

  /**
   * What a move to the cloud carries: the storage folder (into the cloud storage) and the rest (the user
   * folder, the attachments and the database, onto the volume).
   */
  private moveSize(limits: MoveLimits | undefined, appQuota?: number): MoveSize {
    const p = this.o.services.paths;
    const roots = areaRoots(p);
    const rest =
      folderBytes(roots.user, [p.storage]) +
      folderBytes(roots.data) +
      folderBytes(roots.history) +
      (statSync(p.db, { throwIfNoEntry: false })?.size ?? 0);
    // The cloud's limits are the source of truth (a moved assistant is Base until it's subscribed); the app's quota
    // only stands in for an older cloud that sends none.
    const quota = limits?.storageBytes ?? appQuota;
    return {
      storage: folderBytes(p.storage),
      rest,
      ...(quota !== undefined ? { quota } : {}),
      ...(limits ? { volume: limits.volumeBytes } : {}),
    };
  }

  /** The limits the cloud sent with the approval (kept with it), if any. */
  private approvedLimits(): MoveLimits | undefined {
    const raw = kvGet(this.o.services.db, CLOUD_KEY);
    return raw ? (JSON.parse(raw) as { limits?: MoveLimits }).limits : undefined;
  }

  /** The move checked against the cloud's limits; over them, failed with the Size check (the approval kept). */
  private overLimits(limits: MoveLimits | undefined): boolean {
    if (!limits) return false;
    const check = sizeCheck(this.moveSize(limits));
    if (check.ok) return false;
    this.set({ phase: "failed", target: CLOUD_TARGET, checks: [check], detail: "Fix these first, then try again." });
    return true;
  }

  /** A signed move request for the app to send; its one-time key kept to open the answer. */
  private async outgoingRequest(abort: boolean): Promise<{ move: string; key: JWK }> {
    const { move, key, privateJwk } = await this.requests.prepare(abort);
    this.outgoing = { privateJwk, abort };
    return { move, key };
  }

  /**
   * The accounts service's answer to the request the app sent (`status` 0, `{error: "network"}`: it couldn't reach
   * it), as before when this server sent it: a request still waiting is asked about from here (no token needed).
   */
  async cloudAnswered(r: { status: number; body: Record<string, unknown> }): Promise<CloudMoveStep> {
    const out = this.outgoing;
    if (!out) throw new Error("No move request is on its way. Try again.");
    this.outgoing = undefined;
    const a = await this.requests.answer(r, out.privateJwk);
    if (out.abort) {
      if (a.state === "refused" && a.code !== "hosted")
        log.warn("the cloud didn't take the abort; it ends at its expiry", { code: a.code });
    } else if (a.state === "started" && this.overLimits(a.limits)) {
      // An attempt started for a move bigger than the target holds ends before anything is copied: its
      // signed abort is for the app to send. The limits stay with the approval for the next pre-check.
      kvSet(this.o.services.db, CLOUD_KEY, JSON.stringify({ phase: "approved", limits: a.limits }));
      return { status: this.status(), send: await this.outgoingRequest(true) };
    } else await this.cloudAnswer(a);
    return { status: this.status() };
  }

  /**
   * Stops the move: the running attempt ends (its Machine goes; its signed abort is for the app to send); an
   * approval stays. A request still waiting is dropped here.
   */
  async cloudCancel(): Promise<CloudMoveStep> {
    if (this.moved()) throw new Error("Your assistant has moved already.");
    if (this.st.phase === "handing_off") throw new Error("The move is switching over now, so it can't be stopped.");
    const running = !!this.cloudRun;
    this.endTransport();
    this.cloudRun = undefined;
    clearTimeout(this.pollTimer);
    const s = this.o.services;
    if (this.st.phase === "requested") {
      kvSet(s.db, CLOUD_KEY, "");
      s.db.run("DELETE FROM kv WHERE key = ?", [CLOUD_KEY]);
      await this.o.secrets.delete(CLOUD_SECRET);
      this.st = { phase: "idle", checks: [] };
      this.set({});
      return { status: this.status() };
    }
    const send = running ? await this.outgoingRequest(true) : undefined;
    this.sent = { data: [], user: [], history: [] };
    this.manifest = undefined;
    this.st = { phase: kvGet(s.db, CLOUD_KEY) ? "approved" : "idle", target: CLOUD_TARGET, checks: [], detail: APPROVED };
    this.set({});
    return { status: this.status(), ...(send ? { send } : {}) };
  }

  private async cloudAnswer(a: MoveAnswer): Promise<void> {
    const s = this.o.services;
    if (a.state === "pending") {
      kvSet(s.db, CLOUD_KEY, JSON.stringify({ phase: "requested" }));
      await this.o.secrets.set(CLOUD_SECRET, JSON.stringify({ pending: a.pending }));
      this.set({ phase: "requested", target: CLOUD_TARGET, detail: WAITING });
      this.schedulePoll();
    } else if (a.state === "approved") {
      kvSet(s.db, CLOUD_KEY, JSON.stringify({ phase: "approved", ...(a.limits ? { limits: a.limits } : {}) }));
      await this.o.secrets.delete(CLOUD_SECRET);
      // An approved move bigger than the target holds says so now, before "Start the move".
      if (this.overLimits(a.limits)) return;
      this.set({ phase: "approved", target: CLOUD_TARGET, detail: APPROVED });
    } else if (a.state === "started") {
      const limits = a.limits ?? this.approvedLimits();
      kvSet(s.db, CLOUD_KEY, JSON.stringify({ phase: "approved", ...(limits ? { limits } : {}) }));
      await this.cloudRunStart(a);
    } else if (a.state === "refused") {
      if (a.code === "try_later" && this.st.phase === "requested") return; // the same request is asked about again
      this.set({ phase: "failed", target: CLOUD_TARGET, detail: REFUSALS[a.code] ?? TRY_LATER });
    }
  }

  /** A waiting request is asked about until an admin answers it (the person also gets an email). */
  private schedulePoll() {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => void this.poll(), this.o.pollMs ?? POLL_MS);
    this.pollTimer.unref?.();
  }

  private async poll(): Promise<void> {
    if (this.st.phase !== "requested") return;
    try {
      const raw = await this.o.secrets.get(CLOUD_SECRET);
      const pending = raw ? (JSON.parse(raw) as { pending?: Pending }).pending : undefined;
      if (!pending) return;
      const a = await this.requests.poll(pending);
      if (a.state === "pending" || (a.state === "refused" && ["network", "no_cloud", "try_later"].includes(a.code)))
        return this.schedulePoll();
      if (a.state === "refused" && a.code === "bad_request") {
        // The request ran out at the cloud: ask again from the Mac.
        this.o.services.db.run("DELETE FROM kv WHERE key = ?", [CLOUD_KEY]);
        await this.o.secrets.delete(CLOUD_SECRET);
        this.set({ phase: "failed", detail: TRY_LATER });
        return;
      }
      if (a.state === "refused") this.o.services.db.run("DELETE FROM kv WHERE key = ?", [CLOUD_KEY]);
      await this.cloudAnswer(a);
    } catch (err) {
      log.warn("couldn't ask about the move request", { error: String(err) });
      this.schedulePoll();
    }
  }

  /** The ticket checked, the splice dialed, the copy, the target's check, then the switch at once. */
  private async cloudRunStart(a: Extract<MoveAnswer, { state: "started" }>): Promise<void> {
    const moveKeyIds = this.o.moveKeyIds?.() ?? [];
    if (moveKeyIds.length === 0) throw new CantCheckTicket(NO_MOVE_KEY);
    const ticket = await checkTicket(a.ticket, { moveKeyIds, aid: this.o.identity!.id }).catch((err: unknown) => {
      throw new CantCheckTicket(err instanceof Error ? err.message : String(err), { cause: err });
    });
    await this.o.secrets.set(CLOUD_SECRET, JSON.stringify({ start: { ticket: a.ticket, key: a.key } }));
    const run = { ticket, key: a.key };
    this.cloudRun = run;
    this.sent = { data: [], user: [], history: [] };
    this.set({ phase: "setting_up", target: CLOUD_TARGET, checks: this.st.checks, detail: "Preparing your assistant's new home" });
    void (async () => {
      const transport = await this.dialCloud(run, a.code);
      if (this.cloudRun !== run) return transport.close();
      this.transport = transport;
      await this.copy();
      const st = await this.check();
      if (st.phase === "ready") await this.handoff();
    })().catch((err) => {
      // Stopped, and maybe started again since: what this attempt left behind isn't the move's any more.
      if (this.cloudRun !== run) return;
      this.endTransport();
      this.cloudRun = undefined;
      if (err instanceof Stopped) return log.info("the move was cancelled while dialing");
      this.fail(err);
    });
  }

  /** The Mac's end of the splice, dialed until the target is up and answers (it boots meanwhile). */
  private async dialCloud(run: NonNullable<Migration["cloudRun"]>, code: string): Promise<Transport> {
    const { ticket } = run;
    const url = spliceUrl(ticket.gateway, ticket.moveId, "mac");
    const until = Date.now() + DIAL_MS;
    for (;;) {
      try {
        const ch = await Channel.mac(url, { moveId: ticket.moveId, fingerprint: ticket.fingerprint });
        const transport = channelTransport(ch, code);
        // The receiver answers once it's listening.
        const r = await transport.request("GET", "/transfer/status", {});
        if (r.status === 200) return transport;
        transport.close();
      } catch (err) {
        if (Date.now() > until)
          throw new LostConnection(`Couldn't reach your assistant's new home: ${err instanceof Error ? err.message : String(err)}`, {
            cause: err,
          });
      }
      if (this.cloudRun !== run) throw new Stopped("Stopped");
      await Bun.sleep(2000);
    }
  }

  private endTransport() {
    this.transport?.close();
    this.transport = undefined;
  }

  /** What the target has (read-only commands), for the plan. */
  async inspect(target: string): Promise<TargetFacts> {
    const ssh = new Ssh(target, this.o.sshBin);
    const r = await ssh.run(
      `uname -s; uname -m; id -u; sudo -n true 2>/dev/null && echo sudo || echo no-sudo; command -v docker >/dev/null && echo docker || echo no-docker; ` +
        `(docker ps -a --format '{{.Names}}' 2>/dev/null || sudo -n docker ps -a --format '{{.Names}}' 2>/dev/null) | grep -qx krewbot && echo existing || echo none; ` +
        `df -Pk / | tail -1 | awk '{print $4}'`,
    );
    if (r.code !== 0) return { reachable: false, error: r.stderr.trim().slice(0, 400) || `ssh exited ${r.code}` };
    const [os, arch, uid, sudo, docker, existing, freeKb] = r.stdout.trim().split("\n");
    return {
      reachable: true,
      os,
      arch,
      root: uid === "0",
      sudo: uid === "0" || sudo === "sudo",
      docker: docker === "docker",
      existingContainer: existing === "existing",
      freeGb: Math.round(Number(freeKb) / 1024 / 1024),
    };
  }

  /** The steps the approval card lists; without a check's facts, Docker is installed only if missing. */
  plan(target: string, facts?: TargetFacts): string[] {
    return [
      ...(facts?.docker ? [] : [`Install Docker on ${target}${facts ? "" : " if it isn't there"} (get.docker.com)`]),
      `Download the KrewBot image (${this.image}) there and start it as a transfer target`,
      "Copy everything: chats, memory and wiki history, workspace, skills, schedules, tracking, feed, settings, accounts and the vault",
      "Check the copy on the new server (records, files, the model, Google, the browser)",
      "Then ask you before switching over; your devices follow it through the relay",
    ];
  }

  /** Runs set-up, copy and check in the background (after the plan was approved). */
  start(target: string): void {
    if (!["idle", "failed"].includes(this.st.phase)) throw new Error(`A migration is already ${this.st.phase}`);
    const relay = this.relayCheck();
    if (!relay.ok) throw new Error(relay.detail);
    this.ssh = new Ssh(target, this.o.sshBin);
    this.st = { phase: "setting_up", target, checks: [] };
    void this.run().catch((err) => this.fail(err));
  }

  private fail(err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    log.error("migration failed", { detail: raw });
    this.set({ phase: "failed", detail: this.isCloud ? cloudFailText(err) : raw });
    this.o.checked(this.status());
  }

  private async run() {
    await this.setUp();
    await this.copy();
    await this.check();
  }

  private sudo = `S=""; [ "$(id -u)" = 0 ] || S="sudo -n";`;

  private async remote(cmd: string, what: string, input?: string): Promise<string> {
    const r = await this.ssh!.run(`${this.sudo} ${cmd}`, input);
    if (r.code !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout).trim().slice(-500)}`);
    return r.stdout;
  }

  private async setUp() {
    const facts = await this.inspect(this.ssh!.target);
    if (!facts.reachable) throw new Error(`Can't reach ${this.ssh!.target} over SSH: ${facts.error}`);
    if (facts.existingContainer)
      throw new Error(`${this.ssh!.target} already has a container named krewbot; remove it first (or cancel the earlier transfer)`);
    // No progress notes in the chat (2026-11-13): these steps are the move's workings; the log has them.
    if (!facts.docker) {
      log.info("installing Docker on the new server");
      await this.remote(`curl -fsSL https://get.docker.com | $S sh`, "Installing Docker");
    }
    log.info("pulling the KrewBot image", { image: this.image });
    const pull = await this.ssh!.run(`${this.sudo} $S docker pull ${this.image}`);
    if (pull.code !== 0) {
      const login = this.o.services.vault.get("ghcr")?.kind === "login" ? await this.o.services.vault.login("ghcr") : undefined;
      // A registry login is used only when one named "ghcr" is already in the vault; nobody is asked for one.
      if (!login || !/denied|unauthorized|authentication/i.test(pull.stderr)) throw new Error(pullFailText(pull.stderr));
      await this.remote(`$S docker login ghcr.io -u ${shellQuote(login.username)} --password-stdin`, "Signing in to GHCR", login.password);
      await this.remote(`$S docker pull ${this.image}`, "Downloading the image");
    }
    this.code = randomToken(24);
    await this.remote(
      `$S docker run -d --name krewbot --restart unless-stopped -v krewbot:/data ` +
        `-p 127.0.0.1:${this.o.targetPort ?? TARGET_TRANSFER_PORT}:47111 -e KREWBOT_TRANSFER_CODE=${this.code} ${this.image}`,
      "Starting the container",
    );
    this.tunnel = await this.ssh!.tunnel(this.o.targetPort ?? TARGET_TRANSFER_PORT);
    this.transport = tunnelTransport(this.tunnel);
    const deadline = Date.now() + 120_000;
    while (
      !(await this.call("GET", "/transfer/status").then(
        () => true,
        () => false,
      ))
    ) {
      if (Date.now() > deadline) throw new Error("The new container didn't come up");
      await Bun.sleep(1000);
    }
  }

  private async call(method: string, path: string, body?: BodyInit | object): Promise<any> {
    const isJson =
      body !== undefined &&
      !(body instanceof Blob) &&
      !(body instanceof ReadableStream) &&
      typeof body !== "string" &&
      !(body instanceof Uint8Array);
    log.info("transfer request", { method, path });
    if (!this.transport) throw new Error("Not connected to the new server");
    const res = await this.transport.request(
      method,
      path,
      { authorization: `Bearer ${this.code}`, ...(isJson ? { "content-type": "application/json" } : {}) },
      isJson
        ? new TextEncoder().encode(JSON.stringify(body))
        : typeof body === "string"
          ? new TextEncoder().encode(body)
          : (body as Uint8Array | Blob | ReadableStream<Uint8Array> | undefined),
    );
    let out: unknown = {};
    try {
      out = JSON.parse(res.text);
    } catch {
      // not JSON: the status says it
    }
    if (res.status < 200 || res.status >= 300) throw new TransferRefused(`${path}: ${(out as { error?: string }).error ?? res.status}`);
    return out;
  }

  /**
   * The final copy. When its answer is lost (the connection dropped, not a refusal) the new server may have
   * taken it and be running already: relinking here would fight it for the relay. So the new server is asked
   * where it is first.
   */
  private async finish(manifest: Manifest): Promise<{ ok: boolean; checks?: Check[] }> {
    try {
      return (await this.call("POST", "/transfer/finish", manifest)) as { ok: boolean; checks?: Check[] };
    } catch (err) {
      if (err instanceof TransferRefused) throw err;
      log.warn("the final copy's answer was lost; asking the new server whether it took it", { error: String(err) });
      const took = await tookFinalCopy({
        status: async () =>
          ((await this.call("GET", "/transfer/status").catch(() => undefined)) as { state?: ReceiverState } | undefined)?.state,
        // The transfer server stops once done (the real server takes its port); the marker it writes just before
        // starting for real is still there.
        marker: async () =>
          this.cloudRun
            ? (await moveStatus(this.cloudRun.ticket, this.o.fetch))?.status === "handed_off"
            : (
                await this.ssh?.run(`${this.sudo} $S docker exec krewbot test -f /data/${DONE_MARKER} && echo taken`).catch(() => undefined)
              )?.stdout.trim() === "taken",
      });
      if (!took) throw err;
      log.info("the new server took the final copy");
      return { ok: true };
    }
  }

  /** Secrets, the database snapshot and the files the target lacks or has different; returns the manifest. */
  private async send(full: boolean): Promise<Manifest> {
    const s = this.o.services;
    log.info("sending", { full });
    const names = await this.o.secrets.list();
    const values: Record<string, string> = {};
    // The move's own key stays here (the cloud has its answers; the moved assistant has nothing to do with them), and
    // so do the Mac app's own items (its other assistants' credentials): never read, never sent.
    for (const n of names.filter((n) => n !== CLOUD_SECRET && !isAppItem(n))) {
      const v = await this.o.secrets.get(n);
      if (v !== undefined) values[n] = v;
    }
    await this.call("PUT", "/transfer/secrets", values);
    // settings.json, but not its network section: ports and LAN binding belong to each machine.
    const { network: _network, ...settings } = s.settings.file.value;
    await this.call("PUT", "/transfer/settings", settings);

    const tmp = mkdtempSync(join(this.o.tmpDir ?? tmpdir(), "krewbot-migration-"));
    try {
      const dbFile = join(tmp, "krewbot.sqlite");
      snapshotDb(s.db, dbFile);
      const counts = tableCounts(dbFile);
      await this.call("PUT", "/transfer/db", Bun.file(dbFile));

      const roots = areaRoots(s.paths);
      const files = {} as Record<Area, FileEntry[]>;
      for (const area of AREAS) files[area] = await describe(roots[area], this.sent[area]);
      const differ = full
        ? (Object.fromEntries(AREAS.map((a) => [a, files[a].map((f) => f.path)])) as Record<Area, string[]>)
        : ((await this.call("POST", "/transfer/diff", files)) as Partial<Record<Area, string[]>>);
      for (const area of AREAS) {
        // A target older than the history area (2026-12-04) doesn't take it: the memory's pages move, its history doesn't.
        const paths = differ[area] ?? [];
        if (paths.length)
          await this.sendTar(area, roots[area], paths, tmp).catch((err) => {
            if (area !== "history" || !String(err).includes("bad area")) throw err;
            log.warn("the new server doesn't take the memory's history: it starts a new one");
          });
        this.sent[area] = files[area];
      }
      return { files, counts, secrets: Object.keys(values).length };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async sendTar(area: Area, root: string, paths: string[], tmp: string) {
    const list = join(tmp, `${area}.list`);
    await Bun.write(list, paths.join("\n") + "\n");
    // macOS tar: no extended attributes or AppleDouble files, which GNU tar on the target doesn't want.
    const mac = process.platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : [];
    // Streamed as it's made (the storage folder can be hundreds of GB): no copy of it in the temp folder.
    const p = Bun.spawn(lowPriority([systemBin("tar"), "-cf", "-", ...mac, "-C", root, "-T", list]), {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const sent = this.call("PUT", `/transfer/files?area=${area}`, p.stdout).then(
      () => undefined,
      (err: unknown) => err,
    );
    const code = await p.exited;
    // tar's own failure first: the target then only saw a cut-off archive.
    if (code !== 0) {
      await sent;
      throw new Error(`tar: ${(await new Response(p.stderr).text()).slice(0, 300)}`);
    }
    const err = await sent;
    if (err) throw err;
  }

  private manifest?: Manifest;

  private async copy() {
    // A target on an older schema couldn't open this database: stopped before anything is copied.
    const { schema } = (await this.call("GET", "/transfer/status")) as { schema?: number };
    if (schema !== undefined && schema < SCHEMA)
      throw new TargetTooOld(
        `The new server runs an older KrewBot (schema ${schema}, this one ${SCHEMA}): update its image, then try again`,
      );
    this.set({ phase: "copying" });
    log.info("copying the data to the new server");
    this.manifest = await this.send(true);
  }

  /** Has the target check the copy; also used to re-check (e.g. after fixing what failed). */
  async check(): Promise<MigrationStatus> {
    if (!this.transport || !this.manifest) throw new Error("Nothing has been copied yet");
    this.set({ phase: "checking", detail: undefined });
    // A fresh copy first, so the check sees today's data (cheap: only what changed).
    this.manifest = await this.send(false);
    const r = (await this.call("POST", "/transfer/check", this.manifest)) as { ok: boolean; checks: Check[] };
    const checks = [this.relayCheck(this.isCloud), ...(this.isCloud ? [] : [this.devicesCheck()]), ...r.checks];
    const ok = checks.every((c) => c.ok);
    this.set({
      phase: ok ? "ready" : "failed",
      checks,
      detail: ok ? "Ready to switch over" : this.isCloud ? CLOUD_FAILED.generic : "Some checks failed",
    });
    // The cloud move switches over at once: the agent isn't asked.
    if (!this.isCloud) this.o.checked(this.status());
    return this.status();
  }

  /**
   * The approved switch-over. The old server stays in charge if anything fails. This server lets go of its
   * relay link before the new one starts (and links with the same key); the devices are told to drop this
   * server's direct addresses, so they reach the new one through the relay.
   */
  async handoff(): Promise<MigrationStatus> {
    if (this.st.phase !== "ready") throw new Error("The new server isn't ready: check it first");
    const relay = this.relayCheck(this.isCloud);
    if (!relay.ok) throw new Error(relay.detail);
    const s = this.o.services;
    this.set({ phase: "handing_off" });
    s.schedules.stop();
    s.checkIn.stop();
    s.newsPass.stop();
    s.ideasPass.stop();
    await s.turns.freeze(this.isCloud ? CLOUD_FROZEN_TEXT : FROZEN_TEXT);
    let unlinked = false;
    try {
      // This Mac's own device on the new server (it becomes a Connect-mode client): a relay ticket, with a
      // pairing code bound to it, in the database before the final copy. Nothing in the link is a direct
      // address: the new server's aren't known here, and this server's would pair with itself.
      const route = this.o.services.relayRoute()!;
      // In the cloud the Mac comes back through its KrewBot account instead (macJoin).
      let link = "";
      let expiresAt = 0;
      if (!this.cloudRun) {
        // The code lasts as long as the ticket (10 minutes): the app retries until the ticket runs out.
        const p = await s.devices.createPairingCode(undefined, TICKET_SECONDS * 1000);
        expiresAt = p.expiresAt;
        const { ticket, secret, jti } = await s.relayGate.issueTicket(expiresAt);
        await s.devices.bindTicket(p.code, jti);
        link = encodePairingLink(
          { v: 1, serverId: s.settings.serverId, name: s.settings.assistantName, addresses: [], fingerprint: "", code: p.code },
          { aid: route.aid, key: route.key, ticket, secret, relayUrl: route.url },
        );
      }
      const manifest = await this.send(false);
      // Let go of the aid first: the new server's link takes it (the relay would replace this one anyway, with
      // 4000, but this one would then try again).
      s.relayLink.stop();
      unlinked = true;
      const r = await this.finish(manifest);
      if (!r.ok)
        throw new Error(
          `The new server didn't take the final copy: ${(r.checks ?? [])
            .filter((c) => !c.ok)
            .map((c) => `${c.name}: ${c.detail}`)
            .join("; ")}`,
        );
      const cloud = this.cloudRun;
      const moved: Moved = cloud
        ? {
            addresses: [],
            fingerprint: "",
            aid: route.aid,
            cloud: {
              moveId: cloud.ticket.moveId,
              gateway: cloud.ticket.gateway,
              at: Date.now(),
              key: route.key,
              relayUrl: route.url,
              ...(this.moveOh ? { oh: this.moveOh } : {}),
            },
          }
        : { addresses: [], fingerprint: "", target: this.ssh?.target, aid: route.aid };
      kvSet(s.db, MOVED_KEY, JSON.stringify(moved));
      if (cloud) {
        s.db.run("DELETE FROM kv WHERE key = ?", [CLOUD_KEY]);
        this.endTransport();
      } else this.macPairing = { link, until: expiresAt };
      this.aid = route.aid;
      s.events.publish({ type: "server.moved", addresses: moved.addresses, fingerprint: moved.fingerprint });
      // Devices still on a relay session with this server go to the new one: the event first, then the end.
      setTimeout(() => s.relaySessions.closeAll(), 2000);
      this.tunnel?.close();
      this.set({
        phase: "moved",
        detail: cloud ? "Your assistant runs in the cloud now" : `Running on ${this.st.target}; devices reach it through the relay`,
        ...(cloud ? { movedAt: moved.cloud!.at } : {}),
      });
      log.info("handed off", { target: this.st.target });
      return this.status();
    } catch (err) {
      if (unlinked) s.relayLink.start();
      s.turns.unfreeze();
      s.schedules.start();
      s.checkIn.start();
      s.newsPass.start();
      s.ideasPass.start();
      const why = err instanceof Error ? err.message : String(err);
      // The cloud's attempt ends with it (the Mac stays in charge): "Try again" starts a new one.
      this.set(
        this.isCloud
          ? { phase: "failed", detail: cloudFailText(err) }
          : { phase: "ready", detail: `Handoff failed, nothing changed: ${why}` },
      );
      throw err;
    }
  }

  /** Stops a transfer that hasn't handed off, and removes the new container and its volume. */
  async cancel(): Promise<void> {
    if (this.st.phase === "moved" || this.st.phase === "handing_off") throw new Error("Already switched over");
    this.tunnel?.close();
    this.tunnel = undefined;
    if (this.ssh) await this.ssh.run(`${this.sudo} $S docker rm -f krewbot; $S docker volume rm krewbot`);
    this.st = { phase: "idle", checks: [] };
    this.sent = { data: [], user: [], history: [] };
  }
}

/** The new server refused a step (an HTTP error): it answered, so nothing was lost. */
class TransferRefused extends Error {}

// The status line says "Waiting for approval" / "Approved" already.
const WAITING = "You'll get an email, and it shows here.";
const APPROVED = "Start the move when you're ready.";

/** The SSH move's receiver: through the tunnel. */
function tunnelTransport(t: Tunnel): Transport {
  return {
    async request(method, path, headers, body) {
      const res = await fetch(`${t.base}${path}`, {
        method,
        // Generous: a check starts the server and calls the model; big uploads take a while.
        signal: AbortSignal.timeout(path === "/transfer/status" ? 5_000 : 30 * 60_000),
        headers,
        body: body as BodyInit | undefined,
        // A tar streamed as it's made (sendTar).
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      });
      return { status: res.status, text: await res.text() };
    },
    close: () => t.close(),
  };
}

/** The cloud move's receiver: one request at a time over the end-to-end channel (src/move/channel.ts). */
function channelTransport(ch: Channel, code: string): Transport {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    request(method, path, headers, body) {
      const run = queue.then(async () => {
        await ch.send({ method, path, headers: { ...headers, authorization: `Bearer ${code}` } }, body);
        const r = await ch.nextWhole();
        return { status: Number(r.head.status), text: new TextDecoder().decode(r.body) };
      });
      queue = run.catch(() => undefined);
      return run;
    },
    close: () => ch.close(),
  };
}

/**
 * After a lost answer to the final copy: whether the new server took it. "done" says yes; "finishing" is a
 * definite answer (it's still applying the copy), so it's asked again for as long as it says so; any other
 * state says no. With no answer, the done marker on the new machine says yes. No answer at all for `waitMs`
 * (since the last one): no (the old server stays in charge, as before). Still "finishing" after `maxMs`
 * in all (2 hours, decided 2026-11-13): no, unless the marker says yes, so the old server isn't frozen forever
 * by a new one that never finishes.
 */
export async function tookFinalCopy(o: {
  status(): Promise<ReceiverState | undefined>;
  marker(): Promise<boolean>;
  waitMs?: number;
  maxMs?: number;
  everyMs?: number;
}): Promise<boolean> {
  const waitMs = o.waitMs ?? 120_000;
  const started = Date.now();
  let lastAnswer = started;
  for (;;) {
    const state = await o.status();
    if (state === "done") return true;
    if (state !== undefined && state !== "finishing") return false;
    if (state === "finishing") lastAnswer = Date.now();
    if (state === undefined && (await o.marker())) return true;
    if (Date.now() - started >= (o.maxMs ?? 2 * 3600_000)) {
      if (await o.marker()) return true;
      log.warn("the new server is still finishing after 2 hours; this server stays in charge");
      return false;
    }
    if (state === undefined && Date.now() - lastAnswer >= waitMs) {
      log.warn("couldn't tell whether the new server took the final copy; this server stays in charge");
      return false;
    }
    await Bun.sleep(o.everyMs ?? 2000);
  }
}

/**
 * A pairing link with its direct route taken out: no addresses, no certificate, so the device pairs
 * through the relay only. It must carry the relay half, for this assistant.
 */
export function relayOnly(link: string, aid: string): string {
  const url = new URL(link);
  const q = url.searchParams;
  if (url.protocol !== "krewbot:" || ["d", "a", "k", "t", "s", "r"].some((k) => !q.get(k)))
    throw new Error("the new server's pairing link has no relay route (has it joined the relay?)");
  if (q.get("a") !== aid) throw new Error("the new server's pairing link is for another assistant");
  const payload = JSON.parse(Buffer.from(q.get("d")!, "base64url").toString("utf8")) as PairingPayload;
  q.set("d", Buffer.from(JSON.stringify({ ...payload, addresses: [], fingerprint: "" })).toString("base64url"));
  return `krewbot://pair?${q}`;
}

function redactLinks(text: string): string {
  return text.replace(/krewbot:\/\/\S+/g, "(a link)");
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
