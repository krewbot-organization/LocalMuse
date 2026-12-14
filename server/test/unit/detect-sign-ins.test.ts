// What the first run says under Claude and ChatGPT (runtime/detect-sign-ins.ts): Claude Code's and Codex's status
// commands, read from their output; asked once per 30 seconds; nothing asked on a hosted or headless server.
import { expect, test } from "bun:test";
import {
  parseClaudeStatus,
  parseCodexStatus,
  SignInDetector,
  type DetectedSignIns,
  type RunCommand,
} from "../../src/runtime/detect-sign-ins.ts";

const CLAUDE_PLAN = JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "me@icloud.com", subscriptionType: "max" });

test("Claude Code signed in with a plan: its email and plan", () => {
  expect(parseClaudeStatus(CLAUDE_PLAN)).toEqual({ email: "me@icloud.com", plan: "Max" });
  expect(parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }))).toEqual({});
});

test("Claude Code signed out, on an API key, or not answering: nothing", () => {
  expect(parseClaudeStatus(JSON.stringify({ loggedIn: false }))).toBeUndefined();
  expect(parseClaudeStatus(JSON.stringify({ loggedIn: true, authMethod: "console", email: "me@icloud.com" }))).toBeUndefined();
  expect(parseClaudeStatus("Not logged in")).toBeUndefined();
  expect(parseClaudeStatus(undefined)).toBeUndefined();
});

test("Codex: only a ChatGPT sign-in counts", () => {
  expect(parseCodexStatus("Logged in using ChatGPT\n")).toBe(true);
  expect(parseCodexStatus("Logged in using an API key - sk-proj-***\n")).toBe(false);
  expect(parseCodexStatus("Not logged in\n")).toBe(false);
  expect(parseCodexStatus(undefined)).toBe(false);
});

function detector(onPersonsMac: boolean, codex: string | null = "/opt/homebrew/bin/codex") {
  const calls: string[][] = [];
  let now = 0;
  const run: RunCommand = async (argv, env) => {
    calls.push(argv);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    return argv[1] === "auth" ? CLAUDE_PLAN : "Logged in using ChatGPT";
  };
  const d = new SignInDetector({
    claudeExecutable: "/app/claude",
    onPersonsMac,
    connected: async () => ["claude-subscription"],
    run,
    findCodex: () => codex,
    now: () => now,
  });
  return { d, calls, later: (ms: number) => (now += ms) };
}

test("on the person's Mac: both tools asked, then cached for 30 seconds", async () => {
  const { d, calls, later } = detector(true);
  const found: DetectedSignIns = { claudeCode: { email: "me@icloud.com", plan: "Max" }, codex: true, connected: ["claude-subscription"] };
  expect(await d.detect()).toEqual(found);
  expect(calls).toEqual([
    ["/app/claude", "auth", "status", "--json"],
    ["/opt/homebrew/bin/codex", "login", "status"],
  ]);
  later(10_000);
  expect(await d.detect()).toEqual(found);
  expect(calls).toHaveLength(2);
  later(25_000);
  await d.detect();
  expect(calls).toHaveLength(4);
});

test("no codex installed: only Claude Code asked", async () => {
  const { d, calls } = detector(true, null);
  expect(await d.detect()).toEqual({ claudeCode: { email: "me@icloud.com", plan: "Max" }, connected: ["claude-subscription"] });
  expect(calls).toHaveLength(1);
});

test("hosted or headless: only KrewBot's own sign-ins", async () => {
  const { d, calls } = detector(false);
  expect(await d.detect()).toEqual({ connected: ["claude-subscription"] });
  expect(calls).toEqual([]);
});
