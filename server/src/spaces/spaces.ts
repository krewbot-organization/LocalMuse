// Spaces (design §16, decisions of 2026-11-08): self-contained HTML pages the agent builds, one folder each
// in ~/KrewBot/spaces/<name>/ with index.html, the page's own state (state.json) and meta.json (title,
// pinned). The apps show them with no network at all; this check gives the agent a clear error up front
// for anything the web view would block anyway.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { ErrorCodes } from "../protocol/methods.ts";
import type { Space } from "../protocol/models.ts";

export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_STATE_BYTES = 256 * 1024;
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;

interface Meta {
  title: string;
  pinned: boolean;
}

export class Spaces {
  constructor(
    private readonly dir: string,
    private readonly events: EventHub,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  list(): Space[] {
    return readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && NAME.test(d.name) && existsSync(join(this.dir, d.name, "index.html")))
      .map((d) => this.summary(d.name))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  has(name: string): boolean {
    return NAME.test(name) && existsSync(join(this.dir, name, "index.html"));
  }

  get(name: string): { space: Space; html: string; state: string | null } {
    this.need(name);
    const statePath = join(this.dir, name, "state.json");
    return {
      space: this.summary(name),
      html: readFileSync(join(this.dir, name, "index.html"), "utf8"),
      state: existsSync(statePath) ? readFileSync(statePath, "utf8") : null,
    };
  }

  /** Creates or replaces a page. The saved state stays unless `resetState`. */
  save(name: string, title: string, html: string, resetState = false): { space: Space; created: boolean } {
    if (!NAME.test(name))
      throw new RpcError(ErrorCodes.InvalidParams, "A Space name is lowercase letters, digits and dashes, e.g. reading-list");
    const problem = checkPage(html);
    if (problem) throw new RpcError(ErrorCodes.InvalidParams, problem);
    const folder = join(this.dir, name);
    const created = !existsSync(join(folder, "index.html"));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    atomicWrite(join(folder, "index.html"), html);
    const meta = this.meta(name);
    atomicWrite(join(folder, "meta.json"), JSON.stringify({ ...meta, title: title.trim() || name }));
    if (resetState) rmSync(join(folder, "state.json"), { force: true });
    const space = this.summary(name);
    this.events.publish({ type: "space.upserted", space });
    return { space, created };
  }

  /** What the page saved through window.krewbot.save (JSON text). */
  saveState(name: string, state: string): Space {
    this.need(name);
    if (Buffer.byteLength(state) > MAX_STATE_BYTES)
      throw new RpcError(ErrorCodes.InvalidParams, "This page's saved state is too large (256 KB at most)");
    try {
      JSON.parse(state);
    } catch {
      throw new RpcError(ErrorCodes.InvalidParams, "A page's state must be JSON");
    }
    atomicWrite(join(this.dir, name, "state.json"), state);
    const space = this.summary(name);
    this.events.publish({ type: "space.upserted", space, stateOnly: true });
    return space;
  }

  setPinned(name: string, pinned: boolean): Space {
    this.need(name);
    atomicWrite(join(this.dir, name, "meta.json"), JSON.stringify({ ...this.meta(name), pinned }));
    const space = this.summary(name);
    this.events.publish({ type: "space.upserted", space, stateOnly: true });
    return space;
  }

  delete(name: string): void {
    this.need(name);
    rmSync(join(this.dir, name), { recursive: true, force: true });
    this.events.publish({ type: "space.deleted", name });
  }

  private need(name: string) {
    if (!this.has(name)) throw new RpcError(ErrorCodes.NotFound, `No Space named ${name}`);
  }

  private meta(name: string): Meta {
    try {
      const m = JSON.parse(readFileSync(join(this.dir, name, "meta.json"), "utf8")) as Partial<Meta>;
      return { title: typeof m.title === "string" ? m.title : name, pinned: m.pinned === true };
    } catch {
      return { title: name, pinned: false };
    }
  }

  private summary(name: string): Space {
    const page = statSync(join(this.dir, name, "index.html"));
    const statePath = join(this.dir, name, "state.json");
    const stateAt = existsSync(statePath) ? statSync(statePath).mtimeMs : 0;
    const { title, pinned } = this.meta(name);
    return {
      name,
      title,
      pinned,
      updatedAt: Math.round(Math.max(page.mtimeMs, stateAt)),
      pageUpdatedAt: Math.round(page.mtimeMs),
      size: page.size,
    };
  }
}

/**
 * Why a page can't be shown, or undefined. Pages are shown with every load blocked, so anything that
 * loads from outside the page (scripts, styles, images, fonts, frames, fetches) would silently break:
 * say so instead. Links to websites are fine (they open in the browser when tapped).
 */
export function checkPage(html: string): string | undefined {
  if (Buffer.byteLength(html) > MAX_PAGE_BYTES) return "The page is too large (2 MB at most); keep pictures small";
  if (!/<html|<body|<div|<main|<p\b|<h1|<table|<ul|<canvas|<svg/i.test(html)) return "That doesn't look like an HTML page";
  const external = /^\s*(https?:|\/\/|file:|ftp:|ws:|wss:)/i;
  for (const m of html.matchAll(
    /<(script|img|iframe|frame|embed|object|source|video|audio|track|input|link)\b[^>]*?\s(src|href|data|poster|srcset)\s*=\s*["']?([^"'\s>]+)/gi,
  )) {
    const [, tag, attr, value] = m;
    if (tag!.toLowerCase() === "link" && attr!.toLowerCase() === "href")
      return "Pages can't load stylesheets or fonts from elsewhere; put the CSS in a <style> tag";
    if (external.test(value!) || !/^(data:|blob:|#)/i.test(value!)) {
      return `Pages can't load ${tag!.toLowerCase()} ${attr} "${value!.slice(0, 80)}": everything has to be inside the page (data: URLs for pictures, inline <script> and <style>)`;
    }
  }
  if (/<(iframe|frame|embed|object)\b/i.test(html)) return "Pages can't embed other pages or plugins";
  if (/<base\b/i.test(html)) return "Pages can't set a <base>";
  if (/<meta[^>]+http-equiv\s*=\s*["']?refresh/i.test(html)) return "Pages can't redirect";
  if (/@import\b/i.test(html) || /url\(\s*["']?\s*(https?:|\/\/)/i.test(html))
    return "Pages can't load CSS, fonts or pictures from elsewhere; use data: URLs";
  if (
    /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts)\s*\(|new\s+(WebSocket|EventSource|XMLHttpRequest|Worker)\b/.test(
      html,
    )
  ) {
    return "Pages have no network: put the data in the page, and use window.krewbot.load() / save() for what the page keeps";
  }
  return undefined;
}

function atomicWrite(path: string, data: string) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}
