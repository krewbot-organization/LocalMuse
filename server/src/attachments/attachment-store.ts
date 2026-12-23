import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { Db } from "../db/database.ts";
import { logger } from "../core/log.ts";
import { bytesInside, copyInside } from "../core/no-links.ts";
import { newId } from "../core/ids.ts";
import { RpcError } from "../core/errors.ts";
import type { Attachment } from "../protocol/models.ts";

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const log = logger("attachments");
const MODEL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const PHOTO_TYPES = new Set([...MODEL_IMAGE_TYPES, "image/jpg", "image/heic", "image/heif"]);

/** Whether a file of this type and size reaches the model as a picture (else it's a workspace file for its tools). */
export function reachesModelAsPicture(mime: string, size: number): boolean {
  return MODEL_IMAGE_TYPES.has(mime.toLowerCase()) && size <= 5 * 1024 * 1024;
}

interface Row {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: "image" | "file";
  created_at: number;
}

/**
 * Uploaded files (design §5): up to 25 MB each. Images the model supports are sent to it directly;
 * other files are copied into the workspace for the agent's file tools.
 */
export class AttachmentStore {
  constructor(
    private readonly db: Db,
    private readonly dir: string,
    private readonly workspace: string,
  ) {}

  async save(body: ReadableStream<Uint8Array> | Blob, rawName: string, mime: string, deviceId?: string): Promise<Attachment> {
    const id = newId();
    const name = sanitizeName(rawName) || "file";
    const path = join(this.dir, id);
    const blob = body instanceof Blob ? body : await new Response(body).blob();
    if (blob.size > MAX_ATTACHMENT_BYTES) throw new RpcError(413, "Attachments are limited to 25 MB");
    if (blob.size === 0) throw new RpcError(400, "The file is empty");
    await Bun.write(path, blob);
    const kind = mime.startsWith("image/") ? "image" : "file";
    this.db
      .query("INSERT INTO attachments (id, name, mime, size, kind, created_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, name, mime || "application/octet-stream", blob.size, kind, Date.now(), deviceId ?? null);
    return this.get(id);
  }

  get(id: string): Attachment {
    const r = this.db.query("SELECT * FROM attachments WHERE id = ?").get(id) as Row | null;
    if (!r) throw RpcError.notFound("Attachment");
    return { id: r.id, name: r.name, mime: r.mime, size: r.size, kind: r.kind, createdAt: r.created_at };
  }

  /** Removes the stored file; messages that referenced it show it as missing. */
  delete(id: string): void {
    const path = this.filePath(id);
    this.db.query("DELETE FROM attachments WHERE id = ?").run(id);
    rmSync(path, { force: true });
  }

  filePath(id: string): string {
    this.get(id);
    return join(this.dir, id);
  }

  /** Whether the model can take this attachment as an image input. */
  isModelImage(a: Attachment): boolean {
    return a.kind === "image" && reachesModelAsPicture(a.mime, a.size);
  }

  /**
   * A photo the model isn't shown (a HEIC, or over 5 MB, from an app before photos were made smaller): the person may
   * think it was seen. An SVG is text, a file for the agent's tools.
   */
  isUnshownPhoto(a: Attachment): boolean {
    return a.kind === "image" && PHOTO_TYPES.has(a.mime.toLowerCase()) && !this.isModelImage(a);
  }

  readBase64(id: string): string {
    return readFileSync(this.filePath(id)).toString("base64");
  }

  /**
   * Copy into the workspace (workspace/attachments/name) and return the path, avoiding name clashes. The agent writes
   * the workspace: the copy never goes through a link it put there (security audit 2026-12-03, #44).
   */
  copyToWorkspace(a: Attachment): string {
    const dir = join(this.workspace, "attachments");
    // A real folder: anything else in its place (a link) goes.
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) {
      log.warn("workspace/attachments wasn't a folder; replacing it", { link: st.isSymbolicLink() });
      rmSync(dir);
    }
    mkdirSync(dir, { recursive: true });
    const bytes = readFileSync(this.filePath(a.id));
    const ext = extname(a.name);
    const stem = basename(a.name, ext);
    for (let i = 1; ; i++) {
      const name = i === 1 ? a.name : `${stem} (${i})${ext}`;
      const there = lstatSync(join(dir, name), { throwIfNoEntry: false });
      if (
        there
          ? there.isFile() && there.size === bytes.length && bytesInside(this.workspace, `attachments/${name}`)?.equals(bytes)
          : copyInside(this.workspace, `attachments/${name}`, bytes)
      )
        return join(dir, name);
    }
  }
}

function sanitizeName(name: string): string {
  return (
    basename(name.replace(/\\/g, "/"))
      // eslint-disable-next-line no-control-regex -- control characters are what this strips
      .replace(/[\x00-\x1f]/g, "")
      .replace(/^\.+/, "")
      .slice(0, 200)
  );
}
