// The plain-HTTP part of the protocol: pairing, the WebSocket upgrade, and file transfer. Everything else
// goes over the WebSocket as JSON-RPC (methods.ts, events.ts). See protocol/README.md for the routes.
import { Type, type Static } from "@sinclair/typebox";
import { Attachment, Device, Id, Platform } from "./models.ts";

/** Default ports. Internal is 127.0.0.1 only (the Host Mac, the CLI, local engines); LAN is TLS. */
export const DEFAULT_PORTS = { internal: 47110, lan: 47111 } as const;

/** What the QR code / `krewbot://pair?d=<base64url JSON>` link carries. */
export const PairingPayload = Type.Object({
  v: Type.Literal(1),
  serverId: Id,
  name: Type.String({ description: "The assistant's name" }),
  addresses: Type.Array(Type.String({ description: "wss:// URLs to try in order" })),
  fingerprint: Type.String({ description: "SHA-256 of the LAN certificate (DER), hex; the app pins it" }),
  code: Type.String({ description: "One-time pairing code" }),
});
export type PairingPayload = Static<typeof PairingPayload>;

/** A P-256 public key (JWK), as the relay keys are given. */
export const PublicJwk = Type.Object({
  kty: Type.Literal("EC"),
  crv: Type.Literal("P-256"),
  x: Type.String({ minLength: 1, maxLength: 64 }),
  y: Type.String({ minLength: 1, maxLength: 64 }),
});
export type PublicJwk = Static<typeof PublicJwk>;

/**
 * The relay half of a self-hosted server's pairing link (design §4, both routes): the assistant's ID and key,
 * a QR ticket and its secret, and the relay. Same query names as a relay-only link (`a k t s r`).
 */
export interface RelayLinkPart {
  aid: string;
  key: PublicJwk;
  ticket: string;
  secret: string;
  relayUrl: string;
}

/** `krewbot://pair?d=…`, plus the relay half when the server has one (apps that don't know it read only `d`). */
export function encodePairingLink(p: PairingPayload, relay?: RelayLinkPart): string {
  const d = Buffer.from(JSON.stringify(p)).toString("base64url");
  if (!relay) return `krewbot://pair?d=${d}`;
  const q = new URLSearchParams({
    d,
    a: relay.aid,
    k: Buffer.from(JSON.stringify(relay.key)).toString("base64url"),
    t: relay.ticket,
    s: relay.secret,
    r: relay.relayUrl,
  });
  return `krewbot://pair?${q}`;
}

export function decodePairingLink(link: string): PairingPayload {
  const d = new URL(link).searchParams.get("d");
  if (!d) throw new Error("Not a KrewBot pairing link");
  return JSON.parse(Buffer.from(d, "base64url").toString("utf8"));
}

/** `POST /pair` body. */
export const PairRequest = Type.Object({
  code: Type.String({ minLength: 1, maxLength: 64 }),
  name: Type.String({ minLength: 1, maxLength: 100, description: "The device's name, e.g. Alex's iPhone" }),
  platform: Platform,
  /** The device's relay key, when the link carried the relay route: the response then has its pass. */
  deviceKey: Type.Optional(PublicJwk),
  /**
   * With `deviceKey` (required then): an lm-proof signed by that key, claims `{did, aid, nonce, iat}` with
   * `nonce` = "pair:" + sha256hex(code), so a device can only bring a key it holds.
   */
  proof: Type.Optional(Type.String({ maxLength: 8192 })),
});
export type PairRequest = Static<typeof PairRequest>;

/** `POST /pair` response: the device's bearer token, shown once. */
/** The relay route a device paired directly also gets (it sent `deviceKey` and the server uses a relay). */
export const PairRelayRoute = Type.Object({
  url: Type.String({ description: "The relay (settings.json relay.url)" }),
  aid: Type.String({ description: "The assistant's ID on the relay" }),
  key: PublicJwk,
  pass: Type.String({ description: "This device's pass (lm-pass), renewed on each relay connection" }),
});
export type PairRelayRoute = Static<typeof PairRelayRoute>;

export const PairResponse = Type.Object({
  device: Device,
  token: Type.String(),
  serverId: Id,
  assistantName: Type.String(),
  relay: Type.Optional(PairRelayRoute),
});
export type PairResponse = Static<typeof PairResponse>;

/** `POST /attachments` response (body: the file; headers `content-type` and `x-filename`, URI-encoded). */
export const UploadResponse = Type.Object({ attachment: Attachment });
export type UploadResponse = Static<typeof UploadResponse>;

/** `GET /health` (no auth). */
export const Health = Type.Object({ ok: Type.Literal(true), serverId: Id });

/** Body of every non-2xx HTTP response. */
export const HttpError = Type.Object({ error: Type.String() });

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** WebSocket close codes the apps map to distinct states (design §4). */
export const CloseCodes = { DeviceRemoved: 4001, Unauthorized: 4003, ServerStopping: 4010 } as const;
