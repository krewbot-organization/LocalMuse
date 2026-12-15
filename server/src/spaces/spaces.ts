// Spaces (design §16, decisions of 2026-11-08): self-contained HTML pages the agent builds, one folder each
// in ~/KrewBot/spaces/<name>/ with index.html, the page's own state (state.json) and meta.json (title,
// pinned). The apps show them with no network at all; this check gives the agent a clear error up front
// for anything the web view would block anyway.
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "../core/errors.ts";
import { readInside, statInside, writeInside } from "../core/no-links.ts";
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
      .filter((d) => d.isDirectory() && this.has(d.name))
      .map((d) => this.summary(d.name))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);
  }

  /**
   * The folder holds the page as a regular file. The agent can write the folder (hosted, or with full access): a link
   * anywhere in a Space (security audit 2026-12-03, #7) reads as no page, or no state, and is logged.
   */
  has(name: string): boolean {
    return NAME.test(name) && !!statInside(this.dir, `${name}/index.html`);
  }

  get(name: string): { space: Space; html: string; state: string | null } {
    this.need(name);
    return {
      space: this.summary(name),
      html: readInside(this.dir, `${name}/index.html`) ?? "",
      state: readInside(this.dir, `${name}/state.json`) ?? null,
    };
  }

  /** Creates or replaces a page. The saved state stays unless `resetState`. */
  save(name: string, title: string, html: string, resetState = false): { space: Space; created: boolean } {
    if (!NAME.test(name))
      throw new RpcError(ErrorCodes.InvalidParams, "A Space name is lowercase letters, digits and dashes, e.g. reading-list");
    const problem = checkPage(html);
    if (problem) throw new RpcError(ErrorCodes.InvalidParams, problem);
    const created = !this.has(name);
    // A link in the Space's place makes the writes below fail (writeInside): never write through it.
    if (!lstatSync(join(this.dir, name), { throwIfNoEntry: false })) mkdirSync(join(this.dir, name), { mode: 0o700 });
    writeInside(this.dir, `${name}/index.html`, html, 0o600);
    const meta = this.meta(name);
    writeInside(this.dir, `${name}/meta.json`, JSON.stringify({ ...meta, title: title.trim() || name }), 0o600);
    if (resetState) rmSync(join(this.dir, name, "state.json"), { force: true });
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
    writeInside(this.dir, `${name}/state.json`, state, 0o600);
    const space = this.summary(name);
    this.events.publish({ type: "space.upserted", space, stateOnly: true });
    return space;
  }

  setPinned(name: string, pinned: boolean): Space {
    this.need(name);
    writeInside(this.dir, `${name}/meta.json`, JSON.stringify({ ...this.meta(name), pinned }), 0o600);
    const space = this.summary(name);
    this.events.publish({ type: "space.upserted", space, stateOnly: true });
    return space;
  }

  delete(name: string): void {
    this.need(name);
    rmSync(join(this.dir, name), { recursive: true, force: true });
    this.fileDeleted(`spaces/${name}/index.html`);
  }

  /** Removing just the page through Files leaves the user's saved state intact. */
  fileDeleted(path: string): void {
    const name = /^spaces\/([^/]+)\/index\.html$/.exec(path)?.[1];
    if (name && NAME.test(name) && !this.has(name)) this.events.publish({ type: "space.deleted", name });
  }

  private need(name: string) {
    if (!this.has(name)) throw new RpcError(ErrorCodes.NotFound, `No Space named ${name}`);
  }

  private meta(name: string): Meta {
    try {
      const m = JSON.parse(readInside(this.dir, `${name}/meta.json`) ?? "") as Partial<Meta>;
      return { title: typeof m.title === "string" ? m.title : name, pinned: m.pinned === true };
    } catch {
      return { title: name, pinned: false };
    }
  }

  private summary(name: string): Space {
    const page = statInside(this.dir, `${name}/index.html`);
    if (!page) throw new RpcError(ErrorCodes.NotFound, `No Space named ${name}`);
    const stateAt = statInside(this.dir, `${name}/state.json`)?.mtimeMs ?? 0;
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
