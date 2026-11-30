// The model Claude Code runs a chat on when none is chosen (F1, the Settings menu's "Claude Sonnet 5.5 (default)"),
// read from its own session logs: at startup, before any chat turn has said it, so an install that already chatted
// names it at once instead of "Claude Code picks". Only chats' own sessions: background runs choose their model.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import type { ChatStore } from "../../chats/chat-store.ts";

/** How much of a log's end is read: its last replies are there. */
const TAIL_BYTES = 256 * 1024;
const CHATS_LOOKED_AT = 10;

/** The model of the last reply in the most recently active chat that has a Claude Code session, if any. */
export function lastChatModel(configDir: string, chats: ChatStore): string | undefined {
  const projects = join(configDir, "projects");
  if (!existsSync(projects)) return;
  const folders = readdirSync(projects, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(projects, d.name));
  const recent = chats
    .list(true)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, CHATS_LOOKED_AT);
  for (const chat of recent) {
    const session = chats.engineSession(chat.id, "claude");
    if (!session || !/^[\w-]+$/.test(session)) continue;
    for (const folder of folders) {
      const file = join(folder, `${session}.jsonl`);
      if (!existsSync(file)) continue;
      const model = lastAssistantModel(tail(file));
      if (model) return model;
    }
  }
}

/** The last assistant message's model in a Claude Code log (JSON lines). */
export function lastAssistantModel(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"assistant"') || !line.includes('"model"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; message?: { model?: unknown } };
      const model = entry.type === "assistant" ? entry.message?.model : undefined;
      if (typeof model === "string" && /^claude-[a-z0-9.-]+$/.test(model)) return model;
    } catch {
      // A line cut by the tail, or not JSON: the next one up.
    }
  }
}

function tail(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}
