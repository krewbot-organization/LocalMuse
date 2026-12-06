import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import type { AttachmentStore } from "../attachments/attachment-store.ts";
import { RpcError } from "../core/errors.ts";
import type { Db } from "../db/database.ts";
import type { LibraryItem } from "../protocol/models.ts";

/** Folders in the workspace that aren't documents: attachment copies (shown once, as attachments). */
const SKIP_DIRS = new Set(["attachments", "node_modules", ".git"]);
const MAX_ITEMS = 2000;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
};

export function mimeFor(name: string): string {
  return MIME[extname(name).toLowerCase()] ?? "application/octet-stream";
}

/**
 * The Library (design §16): documents the agent created (files in the workspace) and files the user
 * attached, with images as Media. Read-mostly: preview, download, delete. The wiki isn't shown.
 */
export class Library {
  constructor(
    private readonly db: Db,
    private readonly workspace: string,
    private readonly attachments: AttachmentStore,
  ) {}

  list(): LibraryItem[] {
    const items = [...this.workspaceItems(), ...this.attachmentItems()];
    return items.sort((a, b) => b.modifiedAt - a.modifiedAt).slice(0, MAX_ITEMS);
  }

  /** The file on disk for an item id, checked to stay inside the workspace. */
  resolve(id: string): { path: string; item: LibraryItem } {
    if (id.startsWith("att:")) {
      const a = this.attachments.get(id.slice(4));
      return { path: this.attachments.filePath(a.id), item: this.attachmentItem(a.id) };
    }
    if (!id.startsWith("ws:")) throw RpcError.notFound("Library item");
    const rel = id.slice(3);
    const path = resolve(this.workspace, rel);
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      throw RpcError.notFound("Library item");
    }
    const root = realpathSync(this.workspace);
    if (!real.startsWith(root + sep) || rel.split("/").some((p) => p.startsWith(".") || p === "")) throw RpcError.notFound("Library item");
    const st = statSync(real);
    if (!st.isFile()) throw RpcError.notFound("Library item");
    return { path: real, item: this.workspaceItem(rel, st.size, st.mtimeMs) };
  }

  delete(id: string): void {
    const { path } = this.resolve(id);
    if (id.startsWith("att:")) this.attachments.delete(id.slice(4));
    else rmSync(path);
  }

  /** File-name search for the user's search box. */
  search(q: string, limit = 20): LibraryItem[] {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return this.list()
      .filter((i) => words.every((w) => i.name.toLowerCase().includes(w) || (i.path ?? "").toLowerCase().includes(w)))
      .slice(0, limit);
  }

  private workspaceItems(): LibraryItem[] {
    const out: LibraryItem[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 6 || out.length >= MAX_ITEMS) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth === 0 ? SKIP_DIRS.has(e.name) : SKIP_DIRS.has(e.name) && e.name !== "attachments") continue;
          walk(full, depth + 1);
        } else if (e.isFile()) {
          const st = statSync(full);
          out.push(this.workspaceItem(relative(this.workspace, full).split(sep).join("/"), st.size, st.mtimeMs));
        }
      }
    };
    walk(this.workspace, 0);
    return out;
  }

  private workspaceItem(rel: string, size: number, mtime: number): LibraryItem {
    const name = rel.split("/").pop()!;
    const mime = mimeFor(name);
    return {
      id: `ws:${rel}`,
      source: "workspace",
      name,
      path: rel,
      mime,
      size,
      kind: mime.startsWith("image/") ? "image" : "file",
      modifiedAt: Math.round(mtime),
    };
  }

  private attachmentItems(): LibraryItem[] {
    const ids = this.db.query("SELECT id FROM attachments ORDER BY created_at DESC LIMIT ?").all(MAX_ITEMS) as Array<{ id: string }>;
    return ids.map(({ id }) => this.attachmentItem(id));
  }

  private attachmentItem(id: string): LibraryItem {
    const a = this.attachments.get(id);
    return { id: `att:${a.id}`, source: "attachment", name: a.name, mime: a.mime, size: a.size, kind: a.kind, modifiedAt: a.createdAt };
  }
}
