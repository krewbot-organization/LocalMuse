import { HOSTED_INVITE_APPLE } from "../devices/device-registry.ts";
import { randomToken, sha256Hex } from "../core/ids.ts";
import type { Server } from "bun";
import { createHmac } from "node:crypto";
import type { Services } from "../app.ts";
import { httpStatusOf, RpcError } from "../core/errors.ts";
import { logger } from "../core/log.ts";
import { MCP_PATH } from "../mcp/endpoint.ts";
import { Value } from "@sinclair/typebox/value";
import { CloseCodes, MAX_ATTACHMENT_BYTES, PairRequest, type PairResponse, type UploadResponse } from "../protocol/http.ts";
import { reachesModelAsPicture } from "../attachments/attachment-store.ts";
import { ErrorCodes } from "../protocol/methods.ts";
import type { Device } from "../protocol/models.ts";
import type { ChannelFiles } from "../relay/files.ts";
import { checkKeyProof } from "../relay/gate.ts";
import { keyId } from "../relay/signed.ts";
import type { JWK } from "jose";
import { MODEL_PROXY_PREFIX } from "../runtime/model-proxy.ts";
import { notification, type RpcRouter } from "../rpc/router.ts";
import { lanBindAddresses, type LanBind, type LanCertificate } from "../net/tls.ts";
import type { NamedCert } from "../tailscale/system-cert.ts";
import type { VideoTrack } from "../relay/video-track.ts";

/** Files are shown, never run: an HTML or SVG file opened from here can't script this server's origin. */
const FILE_HEADERS = { "x-content-type-options": "nosniff", "content-security-policy": "sandbox" };

type TlsCert = { cert: string; key: string; serverName?: string };

const log = logger("http");

export { CloseCodes };

/**
 * - internal: 127.0.0.1, plain HTTP. Client routes for the Host Mac and the CLI, plus the MCP endpoint
 *   and the model proxy, which only local engines may reach.
 * - lan: loopback and private-range addresses by default (`lanBind`), TLS with the pinned self-signed
 *   certificate. Client routes only. Rebound when the machine's addresses change.
 * - tailnet: 127.0.0.1, plain HTTP, reached only through the Tailscale helper (which terminates TLS).
 *   Client routes only.
 */
type Listener = "internal" | "lan" | "tailnet";

/** Whether a request's Host is one the internal listener answers (it listens on 127.0.0.1 only). */
export function internalHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

interface SocketData {
  device: Device;
  unsubscribe?: () => void;
  /** Turned away because the Mac is asleep: never counted as connected. */
  turnedAway?: boolean;
  connectionId?: string;
  closers?: Set<() => void>;
}

/**
 * A device's live connection, whatever carries it: a WebSocket here, or a WebRTC data channel through the
 * relay (relay/sessions.ts). The RPC, events and closing work the same on both.
 */
export interface DevicePeer {
  data: SocketData;
  /** 1 while open (WebSocket.OPEN). */
  readonly readyState: number;
  send(text: string): unknown;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
  /** Cut off now, without a closing handshake. */
  terminate(): void;
  /** A relay session's live video track (relay/video-track.ts), when it was offered. */
  video?: VideoTrack;
}

export interface ListenOptions {
  host?: string;
  internalPort: number;
  lanPort?: number;
  tailnetPort?: number;
  lanCert: LanCertificate;
  /** Default "private"; read again on each refresh, so a change applies live. */
  lanBind?: () => LanBind;
  /** Where to bind for "private" (tests); default: this machine's interfaces. */
  lanAddresses?: () => string[];
  /** A real certificate for a name (the machine's Tailscale name), served beside the pinned one. */
  namedCert?: () => NamedCert | undefined;
}

/** Said to every connected device before a hosted machine is suspended (HttpServers.sleeping). */
export const SLEEPING = JSON.stringify({ t: "sleeping" });
const SLEEPING_GRACE_MS = 250;

export class HttpServers {
  private servers: Server<SocketData>[] = [];
  /** LAN listeners by bound address. */
  private lan = new Map<string, Server<SocketData>>();
  private lanTimer?: ReturnType<typeof setInterval>;
  private lanWarned = false;
  /** Binds the LAN listener again to where it should be now (after a settings change). */
  refreshLan: () => Promise<void> = async () => {};
  /** Binds the LAN listener anew, with the certificates as they are now. */
  reloadLanCerts: () => Promise<void> = async () => {};
  private namedCert: () => NamedCert | undefined = () => undefined;
  private sockets = new Set<DevicePeer>();
  /**
   * The Mac said it's going to sleep and hasn't said it woke: a device that connects meanwhile (it still can,
   * for the seconds before the Mac is really asleep) is told so too, instead of seeing an assistant that's up.
   */
  private macAsleep = false;
  /** Called with the number of connected devices whenever one connects or goes (a hosted machine's wake clock). */
  onConnectedChanged?: (count: number) => void;
  ports: { internal: number; lan?: number; tailnet?: number } = { internal: 0 };
  /** The host device's token, as written to the data folder (the Mac app's challenge is answered with it). */
  hostToken: () => string | undefined = () => undefined;

  constructor(
    private readonly s: Services,
    private readonly router: RpcRouter,
  ) {
    s.devices.onRemoved((deviceId) => {
      for (const ws of this.sockets) if (ws.data.device.id === deviceId) ws.close(CloseCodes.DeviceRemoved, "device_removed");
    });
  }

  /** The internal listener (this machine only: the apps' host token, the engines' MCP and model calls). */
  start(opts: Pick<ListenOptions, "internalPort">): void {
    const internal = this.listen("internal", { hostname: "127.0.0.1", port: opts.internalPort });
    this.ports.internal = internal.port!;
  }

  /** The listeners devices reach: the LAN one (TLS) and the one the Tailscale node forwards to. */
  openDeviceListeners(opts: Omit<ListenOptions, "internalPort">): void {
    if (opts.lanPort !== undefined) {
      const mode = opts.lanBind ?? (() => "private" as const);
      const addresses = opts.host ? () => [opts.host!] : (opts.lanAddresses ?? (() => lanBindAddresses(mode())));
      if (opts.namedCert) this.namedCert = opts.namedCert;
      this.refreshLan = () => this.bindLan(addresses(), this.ports.lan ?? opts.lanPort!, opts.lanCert);
      this.reloadLanCerts = async () => {
        await this.bindLan([], this.ports.lan ?? opts.lanPort!, opts.lanCert);
        await this.refreshLan();
      };
      void this.refreshLan();
      // Addresses change (another Wi-Fi, a VPN): follow them.
      if (!opts.host) {
        this.lanTimer = setInterval(() => void this.refreshLan(), 10_000);
        this.lanTimer.unref?.();
      }
    }
    if (opts.tailnetPort !== undefined) {
      this.ports.tailnet = this.listen("tailnet", { hostname: "127.0.0.1", port: opts.tailnetPort }).port;
    }
  }

  /** The addresses the LAN listener is bound to now. */
  get lanBound(): string[] {
    return [...this.lan.keys()];
  }

  /**
   * Binds the LAN listener to exactly these addresses, on one port (the first bind picks it when 0).
   * Listeners that go are closed first, so the same port can be bound again; with nothing to close, it
   * binds before returning.
   */
  bindLan(addresses: string[], port: number, cert: LanCertificate): Promise<void> {
    const closing: Promise<unknown>[] = [];
    for (const [address, server] of this.lan) {
      if (addresses.includes(address)) continue;
      // Bun can wait forever on a socket that's mid-close: don't wait longer than half a second.
      closing.push(Promise.race([server.stop(true), Bun.sleep(500)]));
      this.servers = this.servers.filter((s) => s !== server);
      this.lan.delete(address);
    }
    if (!closing.length) {
      this.bindLanNow(addresses, port, cert);
      return Promise.resolve();
    }
    return Promise.all(closing).then(() => this.bindLanNow(addresses, port, cert));
  }

  private bindLanNow(addresses: string[], port: number, cert: LanCertificate): void {
    for (const address of addresses) {
      if (this.lan.has(address)) continue;
      try {
        // The pinned certificate by default; the named one when a client asks for that name (SNI).
        const named = this.namedCert();
        const tls = named
          ? [
              { cert: cert.cert, key: cert.key },
              { cert: named.cert, key: named.key, serverName: named.name },
            ]
          : { cert: cert.cert, key: cert.key };
        const server = this.listen("lan", { hostname: address, port: this.ports.lan ?? port, tls });
        this.lan.set(address, server);
        this.ports.lan ??= server.port;
      } catch (err) {
        log.warn("couldn't listen on a LAN address", { address, error: String(err) });
      }
    }
    const reachable = [...this.lan.keys()].some((a) => a !== "127.0.0.1");
    if (!addresses.length) return; // turned off on purpose
    if (!reachable && !this.lanWarned) {
      this.lanWarned = true;
      log.warn("no private network address: pairing over the local network is unavailable; use Tailscale");
    } else if (reachable) this.lanWarned = false;
  }

  /**
   * A hosted machine about to be suspended (wake-clock.ts): tells every connected device `{t:"sleeping"}`
   * (outside the JSON-RPC, like the relay channel's own messages) and, a moment later, ends its connection.
   * The apps stay quiet until the person does something, and their reconnect wakes the machine. Relay
   * sessions and WebSockets alike (a hosted machine is reached through the relay, but nothing stops a socket).
   * A Mac going to sleep (`system.willSleep`) says it to its other devices only: the host app sleeps with it.
   */
  async sleeping(graceMs = SLEEPING_GRACE_MS, exceptHost = false): Promise<number> {
    if (exceptHost) this.macAsleep = true;
    const peers = [...this.sockets].filter((p) => !(exceptHost && p.data.device.isHost));
    for (const p of peers) {
      try {
        p.send(SLEEPING);
      } catch {
        // gone already
      }
    }
    if (!peers.length) return 0;
    await Bun.sleep(graceMs); // for the message to go out before the close
    for (const p of peers) p.close(1000, "sleeping");
    log.info("said goodnight to the connected devices", { connections: peers.length });
    return peers.length;
  }

  async stop(): Promise<void> {
    if (this.lanTimer) clearInterval(this.lanTimer);
    for (const ws of this.sockets) ws.close(CloseCodes.ServerStopping, "server_stopping");
    await Bun.sleep(50);
    // Bun can wait forever on a socket that's mid-close; cut any stragglers off.
    for (const ws of this.sockets) ws.terminate();
    await Promise.all(this.servers.map((s) => Promise.race([s.stop(true), Bun.sleep(500)])));
    this.servers = [];
  }

  private listen(kind: Listener, opts: { hostname: string; port: number; tls?: TlsCert | TlsCert[] }) {
    const server = Bun.serve<SocketData>({
      ...opts,
      idleTimeout: 120,
      maxRequestBodySize: 26 * 1024 * 1024,
      fetch: (req, srv) => this.route(kind, req, srv),
      websocket: {
        idleTimeout: 120,
        sendPings: true,
        open: (ws) => this.opened(ws),
        message: (ws, msg) => void this.message(ws, msg),
        close: (ws) => this.closed(ws),
      },
    });
    this.servers.push(server);
    return server;
  }

  private async route(kind: Listener, req: Request, srv: Server<SocketData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (kind === "internal") {
        // This machine's own clients name 127.0.0.1 or localhost. A page in KrewBot's browser that reached it some
        // other way (a name resolving to loopback, DNS rebinding, 127.0.0.2) names something else, which the
        // browser's loopback guard can't see (security audit 2026-12-03, #42).
        if (!internalHost(url.hostname)) return new Response("Forbidden", { status: 403 });
        if (path === MCP_PATH) return await this.s.mcp.handle(req);
        if (path.startsWith(MODEL_PROXY_PREFIX + "/") || path === MODEL_PROXY_PREFIX) {
          // A call to the model on this Mac may wait minutes, silently, for its download, load or a slot.
          if (this.s.settings.model.provider === "mac-local") srv.timeout(req, 0);
          return (await this.s.modelAccess.handle?.(req, url)) ?? new Response("Not found", { status: 404 });
        }
      }
      // A migration target checking its copy serves no devices until the handoff (design §17).
      if (this.s.standby && kind !== "internal") return Response.json({ error: "not_ready" }, { status: 503 });
      if (path === "/health") {
        // The Mac app's question to the server on its port: answered only from this Mac, with the host token it
        // can't have without reading the data folder (an HMAC of the app's nonce, never the token).
        const challenge = kind === "internal" ? url.searchParams.get("challenge") : null;
        const token = challenge && challenge.length <= 128 ? this.hostToken() : undefined;
        const proof = token ? createHmac("sha256", token).update(challenge!).digest("hex") : undefined;
        return Response.json({ ok: true, serverId: this.s.settings.serverId, ...(proof ? { proof } : {}) });
      }
      if (path === "/pair" && req.method === "POST") {
        if (!this.s.reach.pairing) return Response.json({ error: "pairing_unavailable" }, { status: 404 });
        return await this.pair(req);
      }

      // The header only: a token in a URL ends up in histories, logs and a served page's own location.
      const token = bearer(req);
      const auth = await this.s.auth.authenticate(token);
      if ("error" in auth) return Response.json({ error: auth.error }, { status: 401 });

      if (path === "/ws") {
        // The apps never send an Origin; a web page does (a page in the agent's browser, or any site).
        if (req.headers.get("origin")) return new Response("Forbidden", { status: 403 });
        if (srv.upgrade(req, { data: { device: auth.device } })) return undefined;
        return new Response("WebSocket upgrade expected", { status: 426 });
      }
      if (path === "/attachments" && req.method === "POST") {
        const name = decodeURIComponent(req.headers.get("x-filename") ?? "file");
        const mime = (req.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
        const len = Number(req.headers.get("content-length") ?? 0);
        if (len > MAX_ATTACHMENT_BYTES) return Response.json({ error: "Attachments are limited to 25 MB" }, { status: 413 });
        if (!req.body) return Response.json({ error: "Empty body" }, { status: 400 });
        // A picture the model in use can't see isn't taken: the person reads why where they added it (runtime/pictures.ts).
        const refused = reachesModelAsPicture(mime, len) ? this.s.pictureRefusal?.() : undefined;
        if (refused) return Response.json({ error: refused }, { status: 415 });
        const attachment = await this.s.attachments.save(await req.blob(), name, mime, auth.device.id);
        return Response.json({ attachment } satisfies UploadResponse);
      }
      const m = path.match(/^\/attachments\/([a-z0-9]+)$/);
      if (m && req.method === "GET") {
        const a = this.s.attachments.get(m[1]!);
        return new Response(Bun.file(this.s.attachments.filePath(a.id)), {
          headers: {
            ...FILE_HEADERS,
            "content-type": a.mime,
            "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(a.name)}`,
          },
        });
      }
      const lib = path.match(/^\/library\/(.+)$/);
      if (lib && req.method === "GET") {
        const { path: file, item } = this.s.library.resolve(decodeURIComponent(lib[1]!));
        const disposition = url.searchParams.has("download") ? "attachment" : "inline";
        return new Response(Bun.file(file), {
          headers: {
            ...FILE_HEADERS,
            "content-type": item.mime,
            "content-disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(item.name)}`,
          },
        });
      }
      // Library → System files on the Mac: any file in the assistant's folder, streamed.
      const sys = path.match(/^\/files\/(.+)$/);
      if (sys && req.method === "GET") {
        const src = this.s.systemFiles.source(decodeURIComponent(sys[1]!));
        const disposition = url.searchParams.has("download") ? "attachment" : "inline";
        const file = Bun.file(src.path);
        return new Response(file, {
          headers: {
            ...FILE_HEADERS,
            "content-type": src.mime,
            "content-length": String(file.size),
            "content-disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(src.name)}`,
          },
        });
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      if (err instanceof RpcError) {
        return Response.json({ error: err.message }, { status: httpStatusOf(err) });
      }
      log.error("request failed", { path, error: String(err) });
      return Response.json({ error: "Internal error" }, { status: 500 });
    }
  }

  private async pair(req: Request): Promise<Response> {
    const body: unknown = await req.json().catch(() => null);
    if (!Value.Check(PairRequest, body)) return Response.json({ error: "code, name and platform are required" }, { status: 400 });
    // The device's relay key (the link carried the relay route): it's known by it from now on, and gets a pass.
    // It comes with a proof that the device holds it, checked before the code is spent.
    let did: string | undefined;
    if (body.deviceKey) {
      try {
        did = await keyId(body.deviceKey);
      } catch {
        return Response.json({ error: "deviceKey isn't a P-256 public key" }, { status: 400 });
      }
      try {
        await checkKeyProof(body.proof, {
          did,
          aid: this.s.relayGate.aid,
          nonce: `pair:${await sha256Hex(body.code)}`,
          nowSeconds: Math.floor(Date.now() / 1000),
        });
      } catch {
        // Most often the device's clock is off: the apps say to check its date and time.
        return Response.json({ error: "bad_proof" }, { status: 400 });
      }
    }
    // A hosted assistant's invite is redeemed through the relay, signed in with Apple: never directly.
    if (this.s.account.hosted) return Response.json({ error: HOSTED_INVITE_APPLE }, { status: 403 });
    const { device, token } = await this.s.devices.pair(body.code, body.name, body.platform, did);
    const route = did ? this.s.relayRoute() : undefined;
    return Response.json({
      device,
      token,
      serverId: this.s.settings.serverId,
      assistantName: this.s.settings.assistantName,
      ...(route && did ? { relay: { ...route, pass: await this.s.relayGate.issuePass(did) } } : {}),
    } satisfies PairResponse);
  }

  /**
   * What the file routes below do, for a relay session's file channels (relay/files.ts): the same stores, so
   * the same limits, names and types.
   */
  readonly files: ChannelFiles = {
    upload: (deviceId, blob, name, mime) => this.s.attachments.save(blob, name, mime, deviceId),
    refuses: (mime, size) => (reachesModelAsPicture(mime, size) ? this.s.pictureRefusal?.() : undefined),
    attachment: (id) => {
      const a = this.s.attachments.get(id);
      return { path: this.s.attachments.filePath(a.id), mime: a.mime, name: a.name };
    },
    library: (id) => {
      const { path, item } = this.s.library.resolve(id);
      return { path, mime: item.mime, name: item.name };
    },
    file: (path) => this.s.systemFiles.source(path),
  };

  /**
   * A connection that came another way (the relay): served like a WebSocket until it closes. `renewFirst` (it
   * came with a pass that has expired within its grace): until relay.enroll has renewed the pass on it,
   * nothing else is served: no events, and every other request is refused with PassExpired.
   */
  attachPeer(peer: DevicePeer, opts?: { renewFirst?: boolean }): { message(text: string): Promise<void>; closed(): void } {
    let renewing = opts?.renewFirst === true;
    let opened = false;
    const open = () => {
      opened = true;
      this.opened(peer);
    };
    if (!renewing) open();
    return {
      message: async (text) => {
        if (!renewing) return this.message(peer, text);
        if ((await this.renewal(peer, text)) && renewing) {
          renewing = false;
          open();
        }
      },
      closed: () => {
        renewing = false;
        if (opened) this.closed(peer);
      },
    };
  }

  /** A request on a connection that must renew its pass first: relay.enroll is served, nothing else. True once it renewed. */
  private async renewal(peer: DevicePeer, text: string): Promise<boolean> {
    let req: { id?: unknown; method?: unknown } | null | undefined;
    try {
      req = JSON.parse(text);
    } catch {
      req = undefined;
    }
    if (req?.method !== "relay.enroll") {
      if (req && typeof req === "object" && req.id !== undefined && peer.readyState === 1) {
        const error = {
          code: ErrorCodes.PassExpired,
          message: "This device's pass has expired: renew it first",
          data: { error: "pass_expired" },
        };
        peer.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, error }));
      }
      return false;
    }
    // Renewal only: the pass is renewed for the key that connected with it, never moved to another one.
    const device = this.s.devices.get(peer.data.device.id);
    const jwk = (req as { params?: { publicJwk?: unknown } }).params?.publicJwk;
    const did = this.s.devices.didOf(peer.data.device.id);
    let same: boolean;
    try {
      same = did !== undefined && typeof jwk === "object" && jwk !== null && (await keyId(jwk as JWK)) === did;
    } catch {
      same = false;
    }
    if (!same) {
      if (req.id !== undefined && peer.readyState === 1) {
        const error = {
          code: ErrorCodes.PassExpired,
          message: "Renew with the key this device connected with",
          data: { error: "pass_expired" },
        };
        peer.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, error }));
      }
      return false;
    }
    const reply = await this.router.dispatch(text, { device });
    if (reply === undefined) return false;
    if (peer.readyState === 1) peer.send(reply);
    return "result" in (JSON.parse(reply) as object);
  }

  /** The Mac woke (system.didWake): devices connect as usual again. */
  awake(): void {
    this.macAsleep = false;
  }

  private opened(ws: DevicePeer) {
    if (this.macAsleep && !ws.data.device.isHost) {
      ws.data.turnedAway = true;
      ws.send(SLEEPING);
      setTimeout(() => ws.close(1000, "sleeping"), SLEEPING_GRACE_MS);
      return;
    }
    this.sockets.add(ws);
    this.onConnectedChanged?.(this.sockets.size);
    this.s.devices.connected(ws.data.device.id);
    ws.data.connectionId ??= randomToken(8);
    ws.data.unsubscribe = this.s.events.subscribe((e) => {
      if (this.s.transcripts.sends(e, ws.data.connectionId)) ws.send(notification("event", this.s.eventFor(e, ws.data.device.id)));
    });
    // After a handoff, a device that comes back here learns where the server went (design §17).
    const moved = this.s.migration?.moved();
    if (moved) ws.send(notification("event", { type: "server.moved", addresses: moved.addresses, fingerprint: moved.fingerprint }));
  }

  private async message(ws: DevicePeer, msg: string | Buffer) {
    if (ws.data.turnedAway) return;
    const device = this.s.devices.get(ws.data.device.id);
    ws.data.connectionId ??= randomToken(8);
    ws.data.closers ??= new Set();
    const closers = ws.data.closers;
    const reply = await this.router.dispatch(typeof msg === "string" ? msg : msg.toString("utf8"), {
      device,
      connectionId: ws.data.connectionId,
      notify: (e) => {
        if (ws.readyState === 1) ws.send(notification("event", e));
      },
      onClose: (fn) => closers.add(fn),
      backedUp: () => ws.getBufferedAmount() > 256 * 1024,
      ...(ws.video ? { video: ws.video } : {}),
    });
    if (reply && ws.readyState === 1) ws.send(reply);
  }

  private closed(ws: DevicePeer) {
    if (ws.data.turnedAway) return;
    this.sockets.delete(ws);
    this.onConnectedChanged?.(this.sockets.size);
    ws.data.unsubscribe?.();
    for (const fn of ws.data.closers ?? []) fn();
    try {
      this.s.devices.disconnected(ws.data.device.id);
    } catch {
      // device was removed
    }
  }
}

function bearer(req: Request): string | undefined {
  const h = req.headers.get("authorization");
  return h?.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : undefined;
}
