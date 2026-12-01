// The target of a move to the cloud (the cloud's DESIGN.md §7.3–§7.5, PROTOCOL.md "Moving a Mac's assistant to the
// cloud"): a Machine the cloud made empty, with the move's file in place of keys. It runs the transfer receiver as an
// SSH move's container does, on its loopback only, and dials the gateway's splice (a hosted Machine takes no inbound
// connections, §7.1): what comes over the channel goes to the receiver. Before the final copy is taken, the moved
// identity and this Machine's data key go to the admin, encrypted to its sealing key (the handoff); the relay's new
// lm-attest comes back with the answer.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JWK } from "jose";
import { logger } from "../core/log.ts";
import { IDENTITY_SECRET, fromPrivateJwk } from "../relay/identity.ts";
import { ATTEST_SECRET } from "../relay/attest.ts";
import { sign } from "../relay/signed.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { POLICY_FILE } from "../settings/settings-file.ts";
import { DONE_MARKER, receiveTransfer, type ReceiverOptions, type RunningApp } from "../migration/receiver.ts";
import { Channel, spliceUrl } from "./channel.ts";
import { encryptResult } from "./crypto.ts";

const log = logger("move");
/** The move's own file the cloud writes on the target: `{moveId, code, key, sealTo}`. */
export const MOVE_FILE = "/run/secrets/krewbot_move";
/** How long the handoff keeps asking while the admin is still on it (503 try_later). */
const HANDOFF_MS = 5 * 60_000;

export interface MoveFile {
  moveId: string;
  /** The receiver's bearer code (it comes over the channel). */
  code: string;
  /** The transfer key: ECDH P-256, private. */
  key: JWK;
  /** The admin's sealing key: ECDH P-256, public. */
  sealTo: JWK;
}

export function readMoveFile(file = MOVE_FILE): MoveFile | undefined {
  if (!existsSync(file)) return undefined;
  const m = JSON.parse(readFileSync(file, "utf8")) as MoveFile;
  if (typeof m.moveId !== "string" || typeof m.code !== "string" || !m.key?.d || !m.sealTo?.x)
    throw new Error("The move's file is malformed");
  return m;
}

/** Whether this start is a cloud move's target: the move's file, and no handoff yet. */
export function isCloudMoveTarget(dataDir: string, file = MOVE_FILE): boolean {
  return existsSync(file) && !existsSync(join(dataDir, DONE_MARKER));
}

/**
 * A cloud move's target, start to end: the receiver on the loopback, the splice dialed to it, the handoff before the
 * final copy is taken. Resolves with the real server.
 */
export function receiveCloudMove(
  o: Pick<ReceiverOptions, "dataDir" | "userDir" | "secrets" | "startApp"> & {
    move: MoveFile;
    gateway: string;
    dataKey: string;
    generation: number;
    fetch?: typeof fetch;
  },
): Promise<RunningApp> {
  let receiver: string | undefined;
  let finished = false;
  void serveSplice({
    gateway: o.gateway,
    move: o.move,
    receiver: () => receiver,
    done: () => finished || existsSync(join(o.dataDir, DONE_MARKER)),
  });
  return receiveTransfer({
    dataDir: o.dataDir,
    userDir: o.userDir,
    code: o.move.code,
    hostname: "127.0.0.1",
    port: 0,
    onListening: (port) => (receiver = `http://127.0.0.1:${port}`),
    beforeDone: () =>
      handOff({ gateway: o.gateway, move: o.move, secrets: o.secrets(), dataKey: o.dataKey, generation: o.generation, fetch: o.fetch }),
    secrets: o.secrets,
    startApp: o.startApp,
  }).finally(() => (finished = true));
}

/** The gateway's address from the Machine's policy (the address its firewall allows). */
export function policyGateway(file = POLICY_FILE): string {
  const p = JSON.parse(readFileSync(file, "utf8")) as { enforced?: { gateway?: { url?: string } } };
  const url = p.enforced?.gateway?.url;
  if (!url) throw new Error("The policy names no gateway");
  return url;
}

/**
 * The splice's Machine end: dials, takes the Mac's requests one at a time and hands each to the local receiver, its
 * answer back. Dials again when the connection ends (the Mac may come back to try again), until `done`.
 */
export async function serveSplice(o: {
  gateway: string;
  move: MoveFile;
  receiver: () => string | undefined;
  done: () => boolean;
}): Promise<void> {
  const url = spliceUrl(o.gateway, o.move.moveId, "machine");
  while (!o.done()) {
    let ch: Channel | undefined;
    try {
      ch = await Channel.machine(url, { moveId: o.move.moveId, transferKey: o.move.key });
      log.info("the Mac's end of the move is here");
      for (;;) {
        const { head, body } = await ch.next();
        const base = o.receiver();
        let status = 503;
        let answer: Uint8Array = new TextEncoder().encode(JSON.stringify({ error: "not ready" }));
        const target = base ? receiverRequest(head, base) : undefined;
        if (base && !target) {
          await new Response(body).arrayBuffer();
          status = 400;
          answer = new TextEncoder().encode(JSON.stringify({ error: "not a transfer request" }));
        } else if (target) {
          // A GET sends no body on: its (empty) one is still read to its end, as the channel needs before the next
          // message (unread, its end could be taken for the next head, sometimes: the connection then broke).
          if (target.method === "GET") await new Response(body).arrayBuffer();
          const res = await fetch(target.url, {
            method: target.method,
            headers: target.headers,
            ...(target.method === "GET" ? {} : { body, duplex: "half" }),
          } as RequestInit);
          status = res.status;
          answer = new Uint8Array(await res.arrayBuffer());
        } else await new Response(body).arrayBuffer();
        await ch.send({ status, headers: { "content-type": "application/json" } }, answer);
        if (o.done()) break;
      }
    } catch (err) {
      if (!o.done()) log.info("the move's connection ended; waiting for the Mac again", { error: String(err) });
    } finally {
      ch?.close();
    }
    if (!o.done()) await Bun.sleep(1000);
  }
}

/** The receiver's routes, as the Mac calls them: `/transfer/<step>`, with an optional plain query. */
const TRANSFER_PATH = /^\/transfer\/[a-z]+(\?[A-Za-z0-9_=&-]*)?$/;
const TRANSFER_METHODS = new Set(["GET", "POST", "PUT"]);
const TRANSFER_HEADERS = ["authorization", "content-type"];

/**
 * A request from the channel's head for the local receiver, or undefined (security review L-2): only a /transfer/
 * route, put after the receiver's own base (never resolved as a URL, which an absolute URL or //host would
 * replace), with only the headers the receiver needs.
 */
export function receiverRequest(
  head: Record<string, unknown>,
  base: string,
): { url: string; method: string; headers: Record<string, string> } | undefined {
  const path = head.path;
  const method = String(head.method ?? "GET");
  if (typeof path !== "string" || !TRANSFER_PATH.test(path) || !TRANSFER_METHODS.has(method)) return undefined;
  const root = new URL(base);
  const url = new URL(`${root.origin}${path}`);
  if (url.origin !== root.origin) return undefined;
  const given = (head.headers && typeof head.headers === "object" ? head.headers : {}) as Record<string, unknown>;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(given))
    if (TRANSFER_HEADERS.includes(k.toLowerCase()) && typeof v === "string") headers[k.toLowerCase()] = v;
  return { url: url.href, method, headers };
}

/**
 * §7.5: the moved identity and this Machine's data key, encrypted to the admin's sealing key, in an lm-move-handoff
 * envelope to the gateway. Asks again while the admin is still on it; a refusal throws. The relay's new lm-attest
 * is kept, so the server starting next has it.
 */
export async function handOff(o: {
  gateway: string;
  move: MoveFile;
  secrets: SecretStore;
  dataKey: string;
  generation: number;
  fetch?: typeof fetch;
  now?: () => number;
  everyMs?: number;
}): Promise<void> {
  const stored = await o.secrets.get(IDENTITY_SECRET);
  if (!stored) throw new Error("The copy has no assistant key");
  const identity = await fromPrivateJwk(JSON.parse(stored) as JWK);
  const keys = await encryptResult(JSON.stringify({ identity: stored, dataKey: o.dataKey }), o.move.sealTo, o.move.moveId);
  const until = Date.now() + HANDOFF_MS;
  for (;;) {
    const iat = (o.now ?? (() => Math.floor(Date.now() / 1000)))();
    const jws = await sign(
      "lm-move-handoff",
      { aid: identity.id, generation: o.generation, iat, nonce: crypto.randomUUID(), moveId: o.move.moveId, keys },
      identity,
    );
    let status = 0;
    let body: { error?: string; attest?: string } = {};
    try {
      const r = await (o.fetch ?? fetch)(new URL("/v1/vm/move-handoff", o.gateway), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jws }),
        signal: AbortSignal.timeout(70_000),
      });
      status = r.status;
      body = (await r.json().catch(() => ({}))) as typeof body;
    } catch (err) {
      log.warn("the handoff got no answer; asking again", { error: String(err) });
    }
    if (status === 200) {
      if (typeof body.attest === "string") await o.secrets.set(ATTEST_SECRET, body.attest);
      log.info("handed off to the cloud");
      return;
    }
    // A refusal (4xx) is final; the gateway failing (500 internal, a proxy's 5xx) is asked again, as a 503 is: a
    // repeat after the admin took it answers 200 again.
    if (status >= 400 && status < 500 && body.error !== "try_later")
      throw new Error(`The cloud refused the handoff (${body.error ?? status})`);
    if (Date.now() > until) throw new Error("The cloud didn't take the handoff in time");
    await Bun.sleep(o.everyMs ?? 2000);
  }
}
