import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { isPublicAddress } from "../net/public-address.ts";
import { cleanSvg } from "./svg.ts";

const log = logger("logos");

/** The largest logo downloaded. */
/** Composio toolkits whose logos ship in the apps (`logo-<name>`): crisp, and no download. */
export const BUNDLED_LOGOS: Readonly<Record<string, string>> = {
  gmail: "gmail",
  googlecalendar: "google_calendar",
  googledrive: "google_drive",
  outlook: "outlook",
};

/** Composio's logo for a toolkit (any app through Composio). */
export const composioLogo = (toolkit: string) => `https://logos.composio.dev/api/${encodeURIComponent(toolkit)}`;

export const MAX_LOGO_BYTES = 64 * 1024;
/** The largest side of a PNG logo kept, and of the PNG an SVG logo is rendered to. */
export const MAX_PNG_SIDE = 1024;
export const RENDER_SIDE = 128;
/** A logo that failed isn't fetched again for this long. */
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
/** A whole download (every redirect and the body) and one render. */
const FETCH_TIMEOUT_MS = 10_000;
const RENDER_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
/** Logos remembered as failed, and downloads at once. */
const MAX_TRACKED = 500;

/** A hostname's addresses (the system resolver by default; tests pass their own). */
export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Logos of apps that don't ship one in the apps (design §15): the server downloads the logo the MCP
 * Registry or Composio publishes, once, keeps it only if it's a small PNG or an SVG that passes a strict
 * allowlist (rendered to a PNG of at most 128 px), and serves the PNG to the apps (`apps.logo`). Devices
 * never fetch from third parties. Every URL and byte is treated as hostile: https only, public addresses
 * only (checked at every redirect and pinned for the connection), 64 KB at most.
 */
export class LogoCache {
  private failed = new Map<string, number>();
  private pending = new Map<string, Promise<string | undefined>>();
  /** Logos promised by keyFor and not kept yet: key → URL. */
  private wanted = new Map<string, string>();

  constructor(
    private readonly dir: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly resolve: Resolver = systemResolver,
  ) {}

  /** The key of an https logo the cache already holds. */
  cached(url: string): string | undefined {
    const key = keyOf(url);
    return existsSync(join(this.dir, `${key}.png`)) ? key : undefined;
  }

  /** Fetches a logo once; its key, or undefined when it isn't usable. */
  async fetch(url: string): Promise<string | undefined> {
    if (!isWebUrl(url)) return undefined;
    const have = this.cached(url);
    if (have) return have;
    const until = this.failed.get(url);
    if (until !== undefined) {
      if (until > this.now()) return undefined;
      this.failed.delete(url);
    }
    let p = this.pending.get(url);
    if (!p) {
      // Too many at once: not now (not a failure; it's asked for again next time).
      if (this.pending.size >= MAX_TRACKED) return undefined;
      p = this.download(url).finally(() => this.pending.delete(url));
      this.pending.set(url, p);
    }
    return p;
  }

  /**
   * The key a logo has or will have, at once (2026-11-16: a list waiting for its logos sent most of them
   * missing, since renders run one at a time). The download starts now; apps.logo waits for it (load).
   * Undefined for a URL that isn't https or failed lately.
   */
  keyFor(url: string): string | undefined {
    if (!isWebUrl(url)) return undefined;
    const have = this.cached(url);
    if (have) return have;
    const until = this.failed.get(url);
    if (until !== undefined && until > this.now()) return undefined;
    const key = keyOf(url);
    this.wanted.delete(key);
    this.wanted.set(key, url);
    while (this.wanted.size > MAX_TRACKED) this.wanted.delete(this.wanted.keys().next().value!);
    void this.fetch(url);
    return key;
  }

  /** A logo for the apps: one kept, or one keyFor promised, once it's downloaded; undefined when unusable. */
  async load(key: string): Promise<{ mime: string; data: Buffer } | undefined> {
    const have = this.get(key);
    if (have) return have;
    const url = this.wanted.get(key);
    if (!url) return undefined;
    await this.fetch(url);
    return this.get(key);
  }

  /** A cached logo, for the apps. */
  get(key: string): { mime: string; data: Buffer } | undefined {
    if (!/^[a-f0-9]{32}$/.test(key)) return undefined;
    const file = join(this.dir, `${key}.png`);
    return existsSync(file) ? { mime: "image/png", data: readFileSync(file) } : undefined;
  }

  private async download(url: string): Promise<string | undefined> {
    try {
      const data = await this.body(url);
      let png: Buffer | undefined;
      const kind = kindOf(data);
      if (kind === "png") png = data;
      else if (kind === "svg") png = await svgToPng(data);
      if (!png) throw new Error("not a small PNG or a plain SVG");
      const key = keyOf(url);
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, `${key}.png`), png, { mode: 0o600 });
      return key;
    } catch (err) {
      log.warn("logo not kept", { url, error: String(err) });
      this.failed.delete(url);
      this.failed.set(url, this.now() + RETRY_AFTER_MS);
      while (this.failed.size > MAX_TRACKED) this.failed.delete(this.failed.keys().next().value!);
      return undefined;
    }
  }

  /** The body at an https URL on a public address, following up to three redirects; at most 64 KB. */
  private async body(start: string): Promise<Buffer> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("timed out")), FETCH_TIMEOUT_MS);
    try {
      let url = new URL(start);
      for (let hop = 0; ; hop++) {
        if (!isWebUrl(url.href)) throw new Error("not https");
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = isIP(host) ? [host] : await this.resolve(host);
        if (!addresses.length || !addresses.every(isPublicAddress)) throw new Error("not a public address");
        // Connect to the address just checked (no second lookup), with the name for the certificate.
        const ip = addresses[0]!;
        const pinned = `https://${isIP(ip) === 6 ? `[${ip}]` : ip}${url.pathname}${url.search}`;
        const res = await this.fetchFn(pinned, {
          headers: { host: url.host, accept: "image/png, image/svg+xml" },
          redirect: "manual",
          signal: abort.signal,
          proxy: false,
          ...(isIP(host) ? {} : { tls: { serverName: host } }),
        } as RequestInit);
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          await res.body?.cancel().catch(() => {});
          if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
          url = new URL(res.headers.get("location")!, url);
          continue;
        }
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        return await readCapped(res, abort, MAX_LOGO_BYTES);
      }
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  }
}

/** The body, counted as it arrives: past `max` bytes the download stops, whatever the headers said. */
async function readCapped(res: Response, abort: AbortController, max: number): Promise<Buffer> {
  if (Number(res.headers.get("content-length") ?? 0) > max) throw new Error("too big");
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      abort.abort(new Error("too big"));
      await reader.cancel().catch(() => {});
      throw new Error("too big");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** https on the default port, with no credentials in it. */
export function isWebUrl(url: string): boolean {
  if (url.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.port === "" && !u.username && !u.password;
}

function keyOf(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 32);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's width and height, from its header. */
export function pngSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 24 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  if (data.readUInt32BE(8) !== 13 || data.toString("latin1", 12, 16) !== "IHDR") return undefined;
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

/**
 * png when the bytes are a small PNG (at most 1024 px a side, so it can't unpack into a huge image on a
 * phone), svg when they're an SVG that passes the allowlist (svg.ts); else undefined.
 */
export function kindOf(data: Buffer): "png" | "svg" | undefined {
  if (data.length === 0 || data.length > MAX_LOGO_BYTES) return undefined;
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const size = pngSize(data);
    return size && size.width > 0 && size.height > 0 && size.width <= MAX_PNG_SIDE && size.height <= MAX_PNG_SIDE ? "png" : undefined;
  }
  return cleanSvg(data) ? "svg" : undefined;
}

const RENDERER = join(import.meta.dir, "render-logo.ts");
/**
 * How to start the renderer. The compiled server is one binary without script files: it renders when run
 * as `render-logo`. From source, Bun runs render-logo.ts.
 */
const COMPILED = Bun.main.includes("$bunfs") || Bun.main.includes("~BUN");
const rendererCommand = (mode: string, px: number) =>
  COMPILED ? [process.execPath, "render-logo", mode, String(px)] : [process.execPath, "--smol", RENDERER, mode, String(px)];
/** Renders run one at a time: each is a short-lived process, and the server may have little memory. */
let renders: Promise<unknown> = Promise.resolve();

/**
 * An SVG logo that passes the allowlist, as a PNG of at most 128 px a side (aspect kept); else undefined.
 * The renderer runs in a child process killed after five seconds: it's native code with no time limit of
 * its own, and a worker thread can't be stopped while inside it.
 */
export function svgToPng(data: Buffer): Promise<Buffer | undefined> {
  const clean = cleanSvg(data);
  if (!clean) return Promise.resolve(undefined);
  const run = renders.then(() => render(clean.svg, clean.width >= clean.height ? "width" : "height"));
  renders = run.catch(() => {});
  return run;
}

async function render(svg: string, mode: "width" | "height"): Promise<Buffer | undefined> {
  const proc = Bun.spawn(lowPriority(rendererCommand(mode, RENDER_SIDE)), {
    // Written and closed by hand: a buffer given as stdin sometimes never reached the renderer's end of
    // input (a render started outside a request waited for it until it was killed).
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: process.env.PATH ?? "" },
    timeout: RENDER_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  proc.stdin.write(svg);
  void Promise.resolve(proc.stdin.end()).catch(() => undefined);
  // A 128 px PNG is well under 256 KB, even of noise.
  const out = await readCapped(new Response(proc.stdout), new AbortController(), 256 * 1024).catch(() => undefined);
  if (!out) proc.kill("SIGKILL");
  if ((await proc.exited) !== 0 || !out) return undefined;
  const size = pngSize(out);
  if (!size || size.width > RENDER_SIDE || size.height > RENDER_SIDE || size.width < 1 || size.height < 1) return undefined;
  return out;
}
