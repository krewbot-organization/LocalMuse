// The Mac's side of a move to the cloud, what isn't the copy itself (the cloud's DESIGN.md §7.1–§7.3, PROTOCOL.md
// "Moving a Mac's assistant to the cloud"): the move requests (each signed by the assistant's own key here, sent to
// the accounts service by the app with its account token, which never leaves it: security review L-1, the cloud's
// D136; a waiting one is asked about here, by its request id and secret), the ticket's check against the
// pinned admin signing key, the move's status at the gateway, and the pre-checks.
import type { JWK } from "jose";
import type { Device, MaxDevices, Schedule, Skill } from "../protocol/models.ts";
import { keyId, sign, verify, type Identity } from "../relay/signed.ts";
import type { Check } from "../migration/diagnostics.ts";
import { decryptResult, importEcdhPrivate, newEcdhKey } from "./crypto.ts";

/** How long one ask waits on the accounts service before the 202 (it waits 20 s itself). */
const ASK_MS = 30_000;

/** A move request still waiting (an admin hasn't approved it yet): what reads its answer later. */
export interface Pending {
  request: string;
  secret: string;
  /** The one-time key's private half (the answer is encrypted to it). */
  key: JWK;
}

/** D232: what the cloud's target holds, sent with `approved` and `started` (bytes): the storage folder and the rest. */
export interface MoveLimits {
  storageBytes: number;
  volumeBytes: number;
}

export type MoveAnswer =
  | { state: "approved"; limits?: MoveLimits }
  | { state: "started"; ticket: string; code: string; key: JWK; limits?: MoveLimits }
  | { state: "aborted" }
  | { state: "pending"; pending: Pending }
  | { state: "refused"; code: string };

export interface Ticket {
  moveId: string;
  aid: string;
  fingerprint: string;
  gateway: string;
  exp: number;
}

/** In words, for the move screen (the reasons the admin gives, PROTOCOL.md). */
export const REFUSALS: Record<string, string> = {
  signed_out: "Your KrewBot account signed out. Sign in again on this Mac, then try again.",
  deleted: "Your KrewBot account was deleted.",
  suspended: "Your KrewBot account is suspended.",
  not_enabled: "Moving to the cloud isn't on for your account yet.",
  hosted: "This assistant is already in the cloud.",
  bad_move: "The cloud didn't accept this Mac's request. Try again.",
  not_available: "Moving to the cloud isn't available yet.",
};

export class MoveRequests {
  constructor(
    private readonly o: {
      identity: Identity;
      /** The accounts service (settings.json cloud.url). */
      cloud: () => string | undefined;
      fetch?: typeof fetch;
    },
  ) {}

  /**
   * A move request (`abort`: the running attempt ends), signed by this assistant's key, with a one-time key its
   * answer comes back encrypted to: the app sends `move` and `key` (and its token) to /v1/account/move itself.
   */
  async prepare(abort = false): Promise<{ move: string; key: JWK; privateJwk: JWK }> {
    const key = await newEcdhKey();
    const privateJwk = (await crypto.subtle.exportKey("jwk", key.privateKey)) as JWK;
    const id = this.o.identity;
    const move = await sign(
      "lm-move",
      { aid: id.id, iat: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(), ...(abort ? { abort: true } : {}) },
      id,
    );
    return { move, key: key.publicJwk, privateJwk };
  }

  /** A waiting request's answer, if it came. */
  async poll(p: Pending): Promise<MoveAnswer> {
    return this.answer(await this.ask("/v1/account/result", { request: p.request, secret: p.secret }), p.key);
  }

  /** An answer from the accounts service (the app's to a prepared request, or a poll's), opened with its one-time key. */
  async answer(r: { status: number; body: Record<string, unknown> }, key: JWK): Promise<MoveAnswer> {
    if (r.status === 202) return { state: "pending", pending: { request: String(r.body.request), secret: String(r.body.secret), key } };
    if (r.status === 200 && typeof r.body.result === "string") {
      const plain = JSON.parse(await decryptResult(r.body.result, await importEcdhPrivate(key), String(r.body.request))) as Record<
        string,
        unknown
      >;
      const limits = limitsOf(plain.limits);
      const withLimits = limits ? { limits } : {};
      if (plain.state === "started")
        return { state: "started", ticket: String(plain.ticket), code: String(plain.code), key, ...withLimits };
      if (plain.state === "approved") return { state: "approved", ...withLimits };
      if (plain.state === "aborted") return { state: "aborted" };
    }
    const code = typeof r.body.error === "string" ? r.body.error : r.status === 503 ? "try_later" : `http_${r.status}`;
    return { state: "refused", code };
  }

  private async ask(path: string, body: object): Promise<{ status: number; body: Record<string, unknown> }> {
    const base = this.o.cloud();
    if (!base) return { status: 0, body: { error: "no_cloud" } };
    try {
      const res = await (this.o.fetch ?? fetch)(new URL(path, base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ASK_MS),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    } catch {
      return { status: 0, body: { error: "network" } };
    }
  }
}

/**
 * The ticket, checked: signed by one of the pinned admin signing keys (D77; more than one while the key rotates, the
 * cloud's §12), for this assistant, not run out.
 */
export async function checkTicket(jws: string, o: { moveKeyIds: readonly string[]; aid: string; now?: number }): Promise<Ticket> {
  const { claims, keyId } = await verify("lm-move-ticket", jws, { now: o.now ?? Math.floor(Date.now() / 1000) });
  if (!o.moveKeyIds.includes(keyId)) throw new Error("The cloud's ticket isn't signed by a move key this KrewBot trusts");
  const t = claims as unknown as Ticket;
  if (t.aid !== o.aid || typeof t.moveId !== "string" || typeof t.fingerprint !== "string" || typeof t.gateway !== "string")
    throw new Error("The cloud's ticket is for another assistant");
  if (!/^https?:\/\//.test(t.gateway)) throw new Error("The cloud's ticket names no gateway");
  return t;
}

/** The move's status at the gateway. */
export async function moveStatus(t: Pick<Ticket, "gateway" | "moveId">, f: typeof fetch = fetch): Promise<{ status: string } | undefined> {
  try {
    const r = await f(new URL(`/v1/move/${t.moveId}`, t.gateway), { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return { status: "unknown" };
    if (!r.ok) return undefined;
    const b = (await r.json()) as { status?: string };
    return { status: String(b.status) };
  } catch {
    return undefined;
  }
}

/** Words that name the Mac's own tools in a task or skill (Messages, Reminders, Calendar): a guess, to list them. */
const MAC_TOOLS = /\b(i?Messages?|iMessage|texts?|Reminders?|Calendars?|mac_[a-z_]+)\b/i;

/**
 * What a hosted assistant's volume takes besides `storage` when an older cloud sends no `limits` (D232: the cloud's
 * `limits.volumeBytes`, its volumes' auto-extend limit, is the source of truth).
 */
export const VOLUME_MAX_BYTES = 9e9;

/**
 * The pre-checks (§7.2): devices past the account's cap (the moving Mac counts as its one Mac, D55) and devices
 * that reach this Mac only directly (they must join the relay first, D46) stop the move; so does a move bigger than
 * the plan holds (D232): the storage folder past the plan's storage, or the rest past the volume. Tasks and skills
 * that use the Mac's own tools are listed (after the move they run only while the Mac is awake).
 */
export function preChecks(o: {
  devices: Device[];
  maxDevices: MaxDevices;
  schedules: Schedule[];
  skills: Skill[];
  /**
   * The relay enforces the device cap (it tells one on the link, D59). False while the cap is paused (the cloud's
   * D132): no move stops for it, as no device would be refused for it.
   */
  capEnforced?: boolean;
  /**
   * What moves, in bytes (D232): the storage folder (into the cloud storage) and the rest (onto the volume); `quota`
   * the plan's storage (the app's, from the subscription's tier; undefined from an app that doesn't send it: not
   * checked).
   */
  size?: MoveSize;
}): Check[] {
  return [...(o.size ? [sizeCheck(o.size)] : []), ...otherChecks(o)];
}

/**
 * What moves, in bytes (D232): the storage folder (into the cloud storage) and the rest (onto the volume), with the
 * target's limits: `quota` its storage (the cloud's `limits.storageBytes`; else the app's, from the subscription's
 * tier; undefined: not checked) and `volume` its volume (the cloud's `limits.volumeBytes`, else VOLUME_MAX_BYTES).
 */
export interface MoveSize {
  storage: number;
  rest: number;
  quota?: number;
  volume?: number;
}

/** D232: the move fits the target, or it's stopped saying which part doesn't. */
export function sizeCheck(size: MoveSize): Check {
  const volume = size.volume ?? VOLUME_MAX_BYTES;
  const overStorage = size.quota !== undefined && size.storage > size.quota;
  const tooBig: string[] = [];
  if (overStorage) tooBig.push(`your storage folder holds ${gb(size.storage)} and your plan's storage holds ${gb(size.quota!)}`);
  if (size.rest > volume)
    tooBig.push(`everything outside the storage folder comes to ${gb(size.rest)} and the cloud holds ${gb(volume)} of it`);
  return {
    name: "Size",
    ok: tooBig.length === 0,
    detail: tooBig.length
      ? `Too big for the cloud: ${tooBig.join(", and ")}. Delete some files first${overStorage ? ", or choose a bigger plan" : ""}.`
      : `${gb(size.storage + size.rest)} to move, within your plan.`,
  };
}

function otherChecks(o: {
  devices: Device[];
  maxDevices: MaxDevices;
  schedules: Schedule[];
  skills: Skill[];
  capEnforced?: boolean;
}): Check[] {
  const macs = o.devices.filter((d) => d.platform === "mac");
  const mobiles = o.devices.filter((d) => d.platform === "iphone");
  const over: string[] = [];
  const capped = o.capEnforced ?? true;
  if (capped && macs.length > o.maxDevices.mac) over.push(`${macs.length} Macs (your plan allows ${o.maxDevices.mac}, your Mac included)`);
  if (capped && mobiles.length > o.maxDevices.mobile)
    over.push(`${mobiles.length} iPhones or iPads (your plan allows ${o.maxDevices.mobile})`);
  const direct = o.devices.filter((d) => !d.isHost && !d.relay);
  const tasks = o.schedules.filter((s) => s.kind === "task" && !s.paused && MAC_TOOLS.test(`${s.title} ${s.prompt ?? ""}`));
  const skills = o.skills.filter((s) => s.enabled && MAC_TOOLS.test(`${s.name} ${s.description}`));
  const macTools = [...tasks.map((t) => t.title), ...skills.map((s) => s.name)];
  return [
    {
      name: "Devices",
      ok: over.length === 0,
      detail: over.length
        ? `Too many devices for the cloud: ${over.join(" and ")}. Remove some in Devices first.`
        : `${o.devices.length} device${o.devices.length === 1 ? "" : "s"}${capped ? ", within your plan." : "."}`,
    },
    {
      name: "Devices on the relay",
      ok: direct.length === 0,
      detail: direct.length
        ? `These devices can't follow it yet: ${direct.map((d) => d.name).join(", ")}. Open KrewBot on each one first, or remove it in Devices.`
        : "Every device can follow it.",
    },
    {
      name: "Mac tools",
      ok: true,
      detail: macTools.length
        ? `These use your Mac's own apps and will run only while your Mac is awake: ${macTools.join(", ")}.`
        : "Nothing depends on your Mac's own apps.",
    },
  ];
}

/** The answer's `limits`, when both are non-negative whole numbers (an older cloud sends none). */
export function limitsOf(v: unknown): MoveLimits | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { storageBytes, volumeBytes } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return ok(storageBytes) && ok(volumeBytes) ? { storageBytes, volumeBytes } : undefined;
}

/** "0.4 GB", "140 GB" (GiB, as the plan's sizes are). */
function gb(bytes: number): string {
  const g = bytes / 1024 ** 3;
  return `${g >= 10 ? Math.round(g) : Math.max(0.1, Math.round(g * 10) / 10)} GB`;
}

export { keyId };
