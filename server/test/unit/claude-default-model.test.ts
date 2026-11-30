// F1: Claude Code's default model, read at startup from the newest chat's own session log (so Settings names it
// before any new chat turn); background runs' sessions, which choose their model, never count.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastAssistantModel, lastChatModel } from "../../src/runtime/claude/default-model.ts";

const line = (o: unknown) => JSON.stringify(o);
const reply = (model: string) => line({ type: "assistant", message: { model, content: [{ type: "text", text: "hi" }] } });

test("the last reply's model in a Claude Code log; cut and other lines are skipped", () => {
  const log = [
    line({ type: "user", message: { content: "hi" } }),
    reply("claude-opus-4-8"),
    reply("claude-sonnet-5-5"),
    '{"type":"assist',
  ].join("\n");
  expect(lastAssistantModel(log)).toBe("claude-sonnet-5-5");
  expect(lastAssistantModel(line({ type: "user", message: { model: "x" } }))).toBeUndefined();
  expect(lastAssistantModel("")).toBeUndefined();
});

test("the newest chat with a session decides; a background run's newer log doesn't", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-default-"));
  const folder = join(dir, "projects", "-Users-me-KrewBot-workspace");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "s-old.jsonl"), reply("claude-opus-4-8"));
  writeFileSync(join(folder, "s-new.jsonl"), reply("claude-sonnet-5-5"));
  writeFileSync(join(folder, "s-checkin.jsonl"), reply("claude-haiku-5-5")); // no chat points to it
  const chats = {
    list: () => [
      { id: "old", lastActivityAt: 1 },
      { id: "none", lastActivityAt: 3 }, // no Claude Code session (another engine)
      { id: "new", lastActivityAt: 2 },
    ],
    engineSession: (id: string) => ({ old: "s-old", new: "s-new" })[id],
  } as never;
  expect(lastChatModel(dir, chats)).toBe("claude-sonnet-5-5");
  expect(lastChatModel(join(dir, "missing"), chats)).toBeUndefined();
});
