// A stand-in for the cloud's gateway, as far as a hosted assistant's messages go (the cloud's
// protocol): the same envelope check, held to the cloud's own vectors
// (protocol/fixtures/cloud/assistant-messages.json, test/unit/cloud-vectors.test.ts), and the same answers.
import type { JWK } from "jose";
import { verify, type Claims, type Kind } from "../../src/relay/signed.ts";

export type MessageKind = "lm-heartbeat" | "lm-devices" | "lm-idle" | "lm-goodbye" | "lm-browser-start" | "lm-browser-idle";
export interface HostedAssistant {
  aid: string;
  publicJwk: JWK;
  generation: number;
  pendingGeneration: number | null;
}

const KEY_ID = /^[A-Za-z0-9_-]{43}$/;
/** A browser session's id: a UUID the assistant makes. */
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const dueTime = (t: unknown) => t === null || Number.isSafeInteger(t);
/** `lastUseAt`: optional for older assistants, else null or seconds. */
const lastUse = (t: unknown) => t === undefined || dueTime(t);

/** The gateway's envelope check: the claims, or the error code it answers with. */
export async function checkEnvelope(
  kind: MessageKind,
  jws: string,
  a: HostedAssistant,
  now: number,
  lastHeartbeat?: number,
): Promise<Claims | string> {
  let claims: Claims;
  try {
    ({ claims } = await verify(kind as Kind, jws, { now, id: a.aid, key: a.publicJwk, maxAgeSeconds: 120 }));
  } catch {
    return "bad_signature";
  }
  if (claims.aid !== a.aid) return "bad_signature";
  const { generation, nonce } = claims;
  if (!Number.isSafeInteger(generation)) return "bad_request";
  if (generation !== a.generation && generation !== a.pendingGeneration) return "stale_generation";
  if (kind === "lm-heartbeat") {
    // The browser machine's session, when one is open (design §14): its id and whether it was used in the last minute.
    const b = claims.browser as { sessionId?: unknown; active?: unknown } | undefined;
    if (b !== undefined && (!b || !SESSION.test(String(b.sessionId)) || typeof b.active !== "boolean")) return "bad_request";
    return lastHeartbeat !== undefined && claims.iat! <= lastHeartbeat ? "stale" : claims;
  }
  if (typeof nonce !== "string" || nonce.length < 1 || nonce.length > 128) return "bad_request";
  if (kind === "lm-goodbye") return claims;
  if (kind === "lm-browser-start") {
    const k = claims.resultKey as Record<string, unknown> | undefined;
    const key = !!k && k.kty === "EC" && k.crv === "P-256" && typeof k.x === "string" && typeof k.y === "string";
    return SESSION.test(String(claims.sessionId)) && (claims.open === "new" || claims.open === "resume") && key ? claims : "bad_request";
  }
  if (kind === "lm-browser-idle")
    return SESSION.test(String(claims.sessionId)) &&
      typeof claims.done === "boolean" &&
      dueTime(claims.lastActivityAt) &&
      claims.lastActivityAt !== null
      ? claims
      : "bad_request";
  if (kind === "lm-idle")
    return [claims.nextDueAt, claims.nextUserDueAt].every(dueTime) && lastUse(claims.lastUseAt) ? claims : "bad_request";
  const { dids, removed, guests } = claims;
  const keys = (v: unknown, test: RegExp) =>
    v === undefined || (Array.isArray(v) && v.length <= 1000 && v.every((d) => typeof d === "string" && test.test(d)));
  const ok =
    Array.isArray(dids) &&
    dids.length <= 1000 &&
    dids.every((d) => typeof d === "string" && KEY_ID.test(d)) &&
    keys(removed, KEY_ID) &&
    keys(guests, /^[A-Za-z0-9_-]{43}$/);
  return ok ? claims : "bad_request";
}

const STATUS: Record<string, number> = {
  bad_signature: 403,
  bad_request: 400,
  stale_generation: 409,
  stale: 409,
  replayed: 409,
  expired: 409,
};

export interface FakeGateway {
  url: string;
  assistant: HostedAssistant;
  /** Every message that passed the check, in order. */
  messages: { kind: MessageKind; claims: Claims }[];
  /** Every refusal, in order. */
  refused: { kind: MessageKind; error: string }[];
  /** The stored device list, and its iat: a different, older list is refused as `stale`. */
  devices: string[];
  /** The names sent with the stored list, by did. */
  deviceNames: Record<string, string>;
  /** The assistant's own name sent with the stored list (the cloud's copy for the account page). */
  assistantName?: string;
  devicesIat: number;
  /** The assistant is being deleted with its account: up reports and heartbeats answer `goodbye`. */
  goodbye: boolean;
  /** How many of the next lm-goodbye to answer 500 (the server sends it again). */
  failGoodbyes: number;
  /** Added to its answers, as the gateway's parking adds them: `{parksAt, parkNoticeAt}`, `{parkedSince}`. */
  idleAnswer: Record<string, unknown>;
  devicesAnswer: Record<string, unknown>;
  /** Added to heartbeat answers (`handOver`, `passcodeReset`, `hours`). */
  heartbeatAnswer: Record<string, unknown>;
  of(kind: MessageKind): Claims[];
  stop(): void;
}

export function startFakeGateway(assistant: HostedAssistant): FakeGateway {
  let lastHeartbeat: number | undefined;
  const nonces = new Set<string>();
  const kinds: Record<string, MessageKind> = {
    heartbeat: "lm-heartbeat",
    devices: "lm-devices",
    idle: "lm-idle",
    goodbye: "lm-goodbye",
  };
  const g: FakeGateway = {
    url: "",
    assistant,
    messages: [],
    refused: [],
    devices: [],
    deviceNames: {},
    devicesIat: 0,
    goodbye: false,
    failGoodbyes: 0,
    idleAnswer: {},
    devicesAnswer: {},
    heartbeatAnswer: {},
    of: (kind) => g.messages.filter((m) => m.kind === kind).map((m) => m.claims),
    stop: () => void server.stop(true),
  };
  const refuse = (kind: MessageKind, error: string, extra: object = {}) => {
    g.refused.push({ kind, error });
    return Response.json({ error, ...extra }, { status: STATUS[error] ?? 500 });
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const kind = path.startsWith("/v1/vm/") ? kinds[path.slice("/v1/vm/".length)] : undefined;
      if (req.method !== "POST" || !kind) return new Response("not found", { status: 404 });
      const body = (await req.json().catch(() => undefined)) as { jws?: unknown } | undefined;
      if (typeof body?.jws !== "string") return refuse(kind, "bad_request");
      const claims = await checkEnvelope(kind, body.jws, g.assistant, Math.floor(Date.now() / 1000), lastHeartbeat);
      if (typeof claims === "string") return refuse(kind, claims);
      if (kind === "lm-heartbeat") {
        lastHeartbeat = claims.iat;
        g.messages.push({ kind, claims });
        return Response.json({ ...(g.goodbye ? { goodbye: true } : {}), ...g.heartbeatAnswer });
      }
      if (nonces.has(claims.nonce as string)) return refuse(kind, "replayed");
      nonces.add(claims.nonce as string);
      if (kind === "lm-devices") {
        // Stored only when it differs, and only from a list signed after the stored one.
        const want = [...new Set(claims.dids as string[])].sort();
        const sent = claims.names && typeof claims.names === "object" ? (claims.names as Record<string, unknown>) : {};
        const names = Object.fromEntries(want.filter((d) => typeof sent[d] === "string").map((d) => [d, sent[d] as string]));
        const name = typeof claims.assistantName === "string" ? claims.assistantName : undefined;
        if (JSON.stringify([want, names, name ?? null]) !== JSON.stringify([g.devices, g.deviceNames, g.assistantName ?? null])) {
          if (claims.iat! <= g.devicesIat) return refuse(kind, "stale", { iat: g.devicesIat });
          g.devices = want;
          g.deviceNames = names;
          g.assistantName = name;
          g.devicesIat = claims.iat!;
        }
        g.messages.push({ kind, claims });
        return Response.json({
          devices: new Set(claims.dids as string[]).size,
          ...(g.goodbye ? { goodbye: true } : {}),
          ...g.devicesAnswer,
        });
      }
      if (kind === "lm-goodbye" && g.failGoodbyes > 0) {
        g.failGoodbyes--;
        return refuse(kind, "internal");
      }
      g.messages.push({ kind, claims });
      if (kind === "lm-goodbye") return Response.json({});
      return Response.json({ state: "suspending", ...g.idleAnswer }, { status: 202 });
    },
  });
  g.url = `http://127.0.0.1:${server.port}`;
  return g;
}
