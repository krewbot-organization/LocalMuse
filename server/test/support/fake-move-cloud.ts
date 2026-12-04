// A stand-in for the KrewBot cloud's side of a move (localmuse-cloud PROTOCOL.md "Moving a Mac's assistant to the
// cloud"), in one process: the accounts service's move and result routes (an admin approves when the test says), the
// target's "place" (the test starts the target server with the move's file it's handed), and the gateway's move
// status, splice and handoff. It checks what the cloud checks: the lm-move's signature, the handoff's envelope by the
// moved aid's key, the identity inside the sealed box is that aid.
import type { ServerWebSocket } from "bun";
import type { JWK } from "jose";
import { decryptResult, encryptResult, newEcdhKey, publicOf } from "../../src/move/crypto.ts";
import type { MoveFile } from "../../src/move/target.ts";
import { base64url, generateIdentity, keyId, sign, verify, type Identity } from "../../src/relay/signed.ts";

export const GOOD_TOKEN = "eyJhbGciOiJFUzI1NiJ9.e30.Z29vZA";

type End = ServerWebSocket<{ moveId: string; side: "mac" | "machine" }>;

export interface FakeMoveCloud {
  url: string;
  moveKey: Identity;
  /** An admin approves the waiting request. */
  approve(): void;
  /** Every move request, as filed. */
  requests: Array<{ aid: string; abort: boolean }>;
  /** The attempt's move (its status), by ID. */
  moves: Map<string, { status: string; aid: string }>;
  /** The move IDs the Mac's end dialed a splice for, in order. */
  macDials: string[];
  handoffs: Array<{ moveId: string; identityOk: boolean }>;
  /** D232: the target's limits sent with `approved` and `started` (none: an older cloud). */
  limits?: { storageBytes: number; volumeBytes: number };
  stop(): void;
}

export async function fakeMoveCloud(o: {
  place(move: MoveFile, gateway: string): void;
  abort?(moveId: string): void;
}): Promise<FakeMoveCloud> {
  const moveKey = await generateIdentity();
  const attestKey = await generateIdentity();
  const sealing = await newEcdhKey();
  const sealingPrivate = sealing.privateKey;
  let approved = false;
  let kept = false;
  const pending = new Map<string, { key: JWK; secret: string }>();
  const moves = new Map<string, { status: string; aid: string; publicJwk: JWK }>();
  const pairs = new Map<string, { mac?: End; machine?: End; held: (string | Uint8Array)[] }>();
  const requests: FakeMoveCloud["requests"] = [];
  const handoffs: FakeMoveCloud["handoffs"] = [];
  const macDials: string[] = [];
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const sealed = async (plain: object, key: JWK, id: string) => encryptResult(JSON.stringify(plain), key, id);

  const server = Bun.serve<{ moveId: string; side: "mac" | "machine" }, never>({
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const p = url.pathname;
      const splice = /^\/v1\/move\/([0-9a-f-]{36})\/splice$/.exec(p);
      if (splice) {
        const side = url.searchParams.get("side") as "mac" | "machine";
        if (side === "mac") macDials.push(splice[1]!);
        if (moves.get(splice[1]!)?.status !== "ready") return json(404, { error: "unknown_move" });
        if (srv.upgrade(req, { data: { moveId: splice[1]!, side } })) return undefined;
        return json(400, { error: "bad_request" });
      }
      const status = /^\/v1\/move\/([0-9a-f-]{36})$/.exec(p);
      if (status) {
        const m = moves.get(status[1]!);
        return m ? json(200, { status: m.status }) : json(404, { error: "unknown_move" });
      }
      const b = (await req.json().catch(() => ({}))) as Record<string, any>;
      // The account log (apple-sign-in-spec §7): nothing logged.
      if (p === "/v1/account/log") return json(200, { entries: [], cursor: "0" });
      if (p === "/v1/account/move") {
        if (b.token !== GOOD_TOKEN) return json(400, { error: "signed_out" });
        let claims: Record<string, unknown>;
        let publicJwk: JWK;
        try {
          ({ claims, publicJwk } = await verify("lm-move", String(b.move), { now: Math.floor(Date.now() / 1000) }));
        } catch {
          return json(400, { error: "bad_move" });
        }
        const aid = String(claims.aid);
        requests.push({ aid, abort: claims.abort === true });
        const id = crypto.randomUUID();
        if (claims.abort === true) {
          for (const [moveId, m] of moves)
            if (m.status === "ready") {
              moves.delete(moveId);
              o.abort?.(moveId);
            }
          return json(200, { request: id, result: await sealed({ state: "aborted" }, b.key, id) });
        }
        if (!kept) {
          const secret = base64url(crypto.getRandomValues(new Uint8Array(16)));
          pending.set(id, { key: b.key, secret });
          return json(202, { request: id, secret });
        }
        // The kept approval: an attempt starts, its target made with the move's file.
        const moveId = crypto.randomUUID();
        const transfer = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
        const key = (await crypto.subtle.exportKey("jwk", (transfer as CryptoKeyPair).privateKey)) as JWK;
        const code = base64url(crypto.getRandomValues(new Uint8Array(32)));
        moves.set(moveId, { status: "ready", aid, publicJwk });
        const now = Math.floor(Date.now() / 1000);
        const ticket = await sign(
          "lm-move-ticket",
          { moveId, aid, fingerprint: await keyId(publicOf(key)), gateway: `http://127.0.0.1:${server.port}`, iat: now, exp: now + 86400 },
          moveKey,
        );
        o.place({ moveId, code, key, sealTo: sealing.publicJwk }, `http://127.0.0.1:${server.port}`);
        const lim = cloud.limits ? { limits: cloud.limits } : {};
        return json(200, { request: id, result: await sealed({ state: "started", ticket, code, ...lim }, b.key, id) });
      }
      if (p === "/v1/account/result") {
        const w = pending.get(String(b.request));
        if (!w || w.secret !== b.secret) return json(400, { error: "bad_request" });
        if (!approved) return json(202, { request: b.request, secret: b.secret });
        pending.delete(String(b.request));
        kept = true;
        const lim = cloud.limits ? { limits: cloud.limits } : {};
        return json(200, { request: b.request, result: await sealed({ state: "approved", ...lim }, w.key, String(b.request)) });
      }
      if (p === "/v1/vm/move-handoff") {
        const header = JSON.parse(Buffer.from(String(b.jws).split(".")[0]!, "base64url").toString()) as { jwk: JWK };
        const unverified = JSON.parse(Buffer.from(String(b.jws).split(".")[1]!, "base64url").toString()) as { moveId: string };
        const m = moves.get(unverified.moveId);
        if (!m) return json(409, { error: "unknown_move" });
        let claims: Record<string, unknown>;
        try {
          ({ claims } = await verify("lm-move-handoff", String(b.jws), {
            now: Math.floor(Date.now() / 1000),
            key: m.publicJwk,
            id: m.aid,
          }));
        } catch {
          return json(403, { error: "bad_signature" });
        }
        void header;
        const keys = JSON.parse(await decryptResult(String(claims.keys), sealingPrivate, unverified.moveId)) as {
          identity: string;
          dataKey: string;
        };
        const jwk = JSON.parse(keys.identity) as JWK;
        const identityOk = (await keyId(publicOf(jwk))) === m.aid && !!keys.dataKey;
        handoffs.push({ moveId: unverified.moveId, identityOk });
        if (!identityOk) return json(409, { error: "wrong_identity" });
        // No invite (the cloud's D165): the target was placed with the account's owner hash and root, and the Mac
        // joins it through the account.
        m.status = "handed_off";
        const now = Math.floor(Date.now() / 1000);
        const attest = await sign("lm-attest", { aid: m.aid, kind: "gateway", iat: now, exp: now + 30 * 86400 }, attestKey);
        return json(200, { attest });
      }
      return json(404, { error: "not_found" });
    },
    websocket: {
      open(ws) {
        const p = pairs.get(ws.data.moveId) ?? { held: [] };
        pairs.set(ws.data.moveId, p);
        p[ws.data.side] = ws;
        const other = p[ws.data.side === "mac" ? "machine" : "mac"];
        if (other) for (const m of p.held.splice(0)) ws.send(m);
      },
      message(ws, msg) {
        const p = pairs.get(ws.data.moveId)!;
        const other = p[ws.data.side === "mac" ? "machine" : "mac"];
        const data = typeof msg === "string" ? msg : new Uint8Array(msg);
        if (other) other.send(data);
        else p.held.push(data);
      },
      close(ws) {
        const p = pairs.get(ws.data.moveId);
        if (!p || p[ws.data.side] !== ws) return;
        pairs.delete(ws.data.moveId);
        p[ws.data.side === "mac" ? "machine" : "mac"]?.close();
      },
    },
  });

  const cloud: FakeMoveCloud = {
    url: `http://127.0.0.1:${server.port}`,
    moveKey,
    approve: () => (approved = true),
    requests,
    moves,
    macDials,
    handoffs,
    stop: () => void server.stop(true),
  };
  return cloud;
}

/**
 * The app's part of a move request (the cloud's D136: the account token never leaves the app): it sends the server's
 * signed request with its token to the accounts service, then hands the answer back (`answer`: migration.cloud.answer).
 */
export async function viaApp<T>(
  cloudUrl: string,
  step: { status: T; send?: { move: string; key: unknown } },
  answer: (r: { status: number; body: Record<string, unknown> }) => Promise<{ status: T }>,
  token = GOOD_TOKEN,
): Promise<T> {
  if (!step.send) return step.status;
  let r: { status: number; body: Record<string, unknown> };
  try {
    const res = await fetch(new URL("/v1/account/move", cloudUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, move: step.send.move, key: step.send.key }),
    });
    r = { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  } catch {
    r = { status: 0, body: { error: "network" } };
  }
  return (await answer(r)).status;
}
