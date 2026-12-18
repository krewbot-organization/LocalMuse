import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ToolResult } from "../../mcp/endpoint.ts";

function digest(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

/** Claude Code materializes MCP images as files. The model may read them during this turn.
 * Never trust a filename from tool output by itself: check the engine directory AND the bytes. */
export class DesktopImages {
  private turns = new Map<string, Map<AbortSignal, { hashes: Set<string>; paths: Set<string> }>>();
  constructor(private readonly config: string) {}

  record(chat: string, signal: AbortSignal, result: ToolResult) {
    const images = result.images ?? [];
    if (!result.image && !images.length) return;
    let active = this.turns.get(chat);
    if (!active) this.turns.set(chat, (active = new Map()));
    let turn = active.get(signal);
    if (!turn) active.set(signal, (turn = { hashes: new Set(), paths: new Set() }));
    for (const image of result.image ? [result.image, ...images] : images) turn.hashes.add(digest(Buffer.from(image.data, "base64")));
  }

  output(chat: string, text: string) {
    const active = this.turns.get(chat);
    return text.replace(
      /\[Image: source: ([^\r\n\]]+\/tool-results\/mcp-krewbot-blob-[\w-]+\.(?:png|jpe?g|webp))\]/gi,
      (_, path: string) => {
        if (active) for (const turn of active.values()) turn.paths.add(path);
        return "[image]";
      },
    );
  }

  end(chat: string, signal: AbortSignal) {
    const active = this.turns.get(chat);
    const turn = active?.get(signal);
    if (!turn || !active) return;
    active.delete(signal);
    if (!active.size) this.turns.delete(chat);
    for (const path of turn.paths) {
      try {
        const root = realpathSync(join(this.config, "projects"));
        const parts = relative(root, path).split(sep);
        if (parts.length !== 4 || parts[0] === ".." || parts[2] !== "tool-results" || realpathSync(path) !== path) continue;
        const stat = lstatSync(path);
        if (stat.isFile() && stat.size <= 32_000_000 && turn.hashes.has(digest(readFileSync(path)))) unlinkSync(path);
      } catch {
        // The engine can already have discarded the file. Do not log paths or image data.
      }
    }
  }
}
