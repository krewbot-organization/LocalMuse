// A stand-in for the relay's registration and assistant link (the relay's protocol for
// accounts and the assistant link): it registers a Mac by any DeviceCheck token, asks for a little proof of work, refuses an
// unregistered aid's link with unknown_assistant, and checks the hello like the real one; it sends a device cap
// on `ready` when given one, and answers forget notes ("Device cap"). Device connects are out of its scope (the
// hosted tests run the real relay for those).
import { leadingZeroBits, powHash } from "../../src/relay/pow.ts";
import { generateIdentity, sign, verify } from "../../src/relay/signed.ts";

const DAY = 86_400;

export async function standInRelay() {
  // The relay's attestation key ("Assistant attestation"): it signs assistants' lm-attest.
  const attestKey = await generateIdentity();
  const relay = {
    registered: [] as Array<{ aid: string }>,
    linked: [] as string[],
    refused: [] as string[],
    /** DeviceCheck tokens /register/device took (any non-empty token is good here). */
    deviceRegistered: [] as Array<{ deviceCheck: string; aid: string; voucher?: unknown }>,
    /** Refuse /register/device with this code (device_limit, …) once. */
    refuseNextDevice: undefined as string | undefined,
    /** The link needs a valid lm-attest in its hello (as the relay with ATTEST=required). */
    requireAttest: false,
    /** Aids the operator banned: their link and attestations are refused with assistant_banned. */
    banned: new Set<string>(),
    /** What /v1/attest took (assistants), in order. */
    attested: [] as Array<{ kind: string; aid: string; previous: boolean; deviceCheck?: string }>,
    /** Refuse /v1/attest with this code once (device_limit, apple_unavailable, bad_previous, …). */
    refuseNextAttest: undefined as string | undefined,
    /** Hellos the link got, with the lm-attest each carried. */
    hellos: [] as Array<{ aid: string; attest?: string }>,
    /** The device cap `ready` carries (the relay's device cap); none: no cap. */
    maxDevices: undefined as { mac: number; mobile: number } | undefined,
    /** The dids forget notes freed (checked as the relay does: the aid's key, iat within 60 s), in order. */
    forgotten: [] as string[],
    /** Answer the next forget note with this code (failed, …) instead of freeing the place. */
    refuseNextForget: undefined as string | undefined,
    /** Closes the assistant's links (it links again by itself). */
    dropLinks: () => {
      for (const ws of links) ws.close(1012);
    },
    /** How long an lm-attest it issues lasts (seconds). */
    attestLife: 90 * DAY,
    /** An assistant lm-attest as this relay signs one. */
    issue: (aid: string, kind: string, o: { iat?: number; exp?: number } = {}) =>
      sign("lm-attest", { aid, kind, env: "production", iat: o.iat ?? now(), exp: o.exp ?? now() + relay.attestLife }, attestKey),
    /** An lm-attest this relay signed for `aid` (and `kind`), not expired more than `graceS` ago. */
    checks: async (jws: unknown, aid: string, kind?: string, graceS = 0) => {
      try {
        const v = await verify("lm-attest", String(jws), { now: now(), key: attestKey.publicJwk, expiredGraceSeconds: graceS });
        return v.claims.aid === aid && v.claims.did === undefined && (kind === undefined || v.claims.kind === kind) ? v.claims : undefined;
      } catch {
        return undefined;
      }
    },
    get url() {
      return `ws://127.0.0.1:${server.port}`;
    },
    stop: () => server.stop(true),
  };
  const now = () => Math.floor(Date.now() / 1000);
  const links = new Set<import("bun").ServerWebSocket<{ aid: string }>>();
  const server = Bun.serve<{ aid: string }>({
    port: 0,
    websocket: {
      // The room gate: an aid that isn't registered is refused at once.
      open: (ws) => {
        if (!relay.registered.some((r) => r.aid === ws.data.aid)) {
          relay.refused.push(ws.data.aid);
          ws.send(JSON.stringify({ t: "error", code: "unknown_assistant" }));
          return ws.close(1008);
        }
        ws.send(JSON.stringify({ t: "challenge", nonce: "n1" }));
      },
      close: (ws) => void links.delete(ws),
      message: async (ws, text) => {
        if (text === "ping") return void ws.send("pong");
        const m = JSON.parse(String(text)) as { t: string; jws: string; attest?: string; note?: string };
        if (m.t === "forget") {
          let did: string | undefined;
          try {
            const v = await verify("lm-forget", String(m.note), { now: now(), id: ws.data.aid, maxAgeSeconds: 60 });
            if (v.claims.aid === ws.data.aid && typeof v.claims.did === "string") did = v.claims.did;
          } catch {
            // bad_proof below
          }
          const code = !did ? "bad_proof" : relay.refuseNextForget;
          relay.refuseNextForget = undefined;
          if (did && !code) relay.forgotten.push(did);
          return void ws.send(JSON.stringify({ t: "forgotten", ...(did ? { did } : {}), ...(code ? { code } : {}) }));
        }
        if (m.t !== "hello") return;
        const v = await verify("lm-hello", m.jws, { now: now(), id: ws.data.aid });
        if (v.claims.nonce !== "n1") return ws.close(4400);
        // A hello without the attest field (even empty) is from before attestation: told to update (item 7).
        if (m.attest === undefined) {
          ws.send(JSON.stringify({ t: "error", code: "unsupported_version" }));
          return ws.close(1008);
        }
        relay.hellos.push({ aid: ws.data.aid, ...(m.attest ? { attest: m.attest } : {}) });
        if (relay.requireAttest && !(await relay.checks(m.attest, ws.data.aid))) {
          ws.send(JSON.stringify({ t: "error", code: "attest_required" }));
          return ws.close(1008);
        }
        if (relay.requireAttest && relay.banned.has(ws.data.aid)) {
          ws.send(JSON.stringify({ t: "error", code: "assistant_banned" }));
          return ws.close(1008);
        }
        relay.linked.push(ws.data.aid);
        links.add(ws);
        ws.send(JSON.stringify({ t: "ready", ...(relay.maxDevices ? { maxDevices: relay.maxDevices } : {}) }));
      },
    },
    fetch: async (req, srv) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/assistant")
        return srv.upgrade(req, { data: { aid: new URL(req.url).searchParams.get("aid") ?? "" } })
          ? undefined
          : new Response("", { status: 400 });
      if (path === "/v1/attest/challenge" && req.method === "POST") return Response.json({ challenge: `${now()}.6.amac`, bits: 6 });
      if (path === "/v1/attest" && req.method === "POST") {
        const b = (await req.json()) as {
          kind?: string;
          aid?: string;
          challenge?: string;
          pow?: { nonce: string };
          proof?: string;
          deviceCheck?: string;
          previous?: string;
        };
        const aid = String(b.aid ?? "");
        try {
          const v = await verify("lm-hello", String(b.proof), { now: now(), id: aid, maxAgeSeconds: 60 });
          if (v.claims.aid !== aid || v.claims.nonce !== b.challenge) throw new Error("bad");
        } catch {
          return Response.json({ error: "bad_proof" }, { status: 400 });
        }
        if (!b.challenge || !b.pow || leadingZeroBits(powHash(b.challenge, aid, b.pow.nonce)) < 6)
          return Response.json({ error: "bad_pow" }, { status: 400 });
        const kind = String(b.kind);
        if (relay.banned.has(aid)) return Response.json({ error: "assistant_banned" }, { status: 403 });
        if (b.previous !== undefined && !(await relay.checks(b.previous, aid, kind, 180 * DAY)))
          return Response.json({ error: "bad_previous" }, { status: 400 });
        // Without previous, an account's aid renews by its account; a Mac joins by /v1/register/device instead (no
        // account-less admission any more, since 2026-11-16).
        if (b.previous === undefined && kind === "devicecheck") return Response.json({ error: "bad_previous" }, { status: 400 });
        if (!relay.registered.some((r) => r.aid === aid)) return Response.json({ error: "unknown_assistant" }, { status: 404 });
        if (kind === "devicecheck" && !b.deviceCheck) return Response.json({ error: "bad_token" }, { status: 400 });
        if (relay.refuseNextAttest) {
          const error = relay.refuseNextAttest;
          relay.refuseNextAttest = undefined;
          if (error === "identity_pool_full") return Response.json({ error }, { status: 429, headers: { "retry-after": "7200" } });
          const status = error === "apple_unavailable" ? 503 : error === "bad_previous" || error === "bad_token" ? 400 : 403;
          return Response.json({ error }, { status });
        }
        relay.attested.push({ kind, aid, previous: b.previous !== undefined, ...(b.deviceCheck ? { deviceCheck: b.deviceCheck } : {}) });
        return Response.json({ attest: await relay.issue(aid, kind) });
      }
      if (path === "/v1/register/device") {
        const b = (await req.json()) as {
          registration?: string;
          deviceCheck?: string;
          challenge?: string;
          pow?: { nonce: string };
          voucher?: unknown;
        };
        let devAid: string;
        try {
          const v = await verify("lm-register", String(b.registration), { now: now(), maxAgeSeconds: 600 });
          if (v.claims.aid !== v.keyId || v.claims.eh !== undefined) throw new Error("bad");
          devAid = v.keyId;
        } catch {
          return Response.json({ error: "bad_registration" }, { status: 400 });
        }
        if (!b.challenge || !b.pow || leadingZeroBits(powHash(b.challenge, devAid, b.pow.nonce)) < 6)
          return Response.json({ error: "bad_pow" }, { status: 400 });
        if (relay.banned.has(devAid)) return Response.json({ error: "assistant_banned" }, { status: 403 });
        if (!b.deviceCheck) return Response.json({ error: "bad_token" }, { status: 400 });
        if (relay.refuseNextDevice) {
          const error = relay.refuseNextDevice;
          relay.refuseNextDevice = undefined;
          if (error === "identity_pool_full") return Response.json({ error }, { status: 429, headers: { "retry-after": "7200" } });
          return Response.json({ error }, { status: error === "apple_unavailable" ? 503 : error === "bad_token" ? 400 : 403 });
        }
        relay.deviceRegistered.push({ deviceCheck: b.deviceCheck, aid: devAid, ...(b.voucher ? { voucher: b.voucher } : {}) });
        if (!relay.registered.some((r) => r.aid === devAid)) relay.registered.push({ aid: devAid });
        return Response.json({ aid: devAid, attest: await relay.issue(devAid, "devicecheck") });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return relay;
}
