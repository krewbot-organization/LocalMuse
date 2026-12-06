// "Sign in with Claude" / "Sign in with ChatGPT" (runtime/sign-in.ts): the Claude flow reads Claude Code's screen
// for the link and the token; a code pasted from another device is typed in; ChatGPT saves the model OpenCode offers.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { plainText, SubscriptionSignIn, type SignInState } from "../../src/runtime/sign-in.ts";

const TOKEN = `sk-ant-oat01-${"a".repeat(90)}`;

/**
 * A stand-in for `claude setup-token`: colors and cursor moves around the link, waits for a code, prints a token.
 * Its input is like Claude Code's (Ink, raw mode): a chunk of several characters is a paste, Enter included; only
 * an Enter on its own sends the field. A wrong code is an "OAuth error" and a wait for Enter, as Claude Code does.
 */
function fakeClaude(): string {
  const dir = mkdtempSync(join(tmpdir(), "lm-fake-claude-"));
  const f = join(dir, "claude");
  writeFileSync(
    f,
    `#!/bin/sh
[ -t 0 ] || { echo "not a terminal"; exit 1; }
printf '\\033[1mWelcome to Claude Code\\033[0m\\r\\n\\033[2K'
printf 'Browser didn'"'"'t open? Use the url below\\r\\n\\033[36mhttps://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\\033[39m\\r\\n'
printf 'Paste code here if prompted > '
stty raw -echo
code=""
enter=$(printf '\\r')
while :; do
  chunk=$(dd bs=4096 count=1 2>/dev/null)
  [ "$chunk" = "$enter" ] && break
  code="$code$chunk"
done
stty sane
[ "$code" = "nope" ] && { printf '\\r\\n\\033[31m✘ OAuth error: That code wasn'"'"'t accepted. Sign in again to get a new code.\\033[0m\\r\\nPress Enter to retry\\r\\n'; sleep 30; }
[ "$code" = "abc#123" ] || { echo "wrong code: $code"; exit 1; }
printf '\\r\\n\\033[32m✓ Long-lived authentication token created\\033[0m\\r\\n${TOKEN}\\r\\n'
sleep 5
`,
  );
  chmodSync(f, 0o755);
  return f;
}

async function until(get: () => SignInState, phase: string) {
  for (let i = 0; i < 100 && get().phase !== phase; i++) await Bun.sleep(50);
  return get();
}

test("Claude: the link shows, a pasted code goes in, and the token is saved (never returned)", async () => {
  const saved: Array<[string, string | undefined]> = [];
  const s = new SubscriptionSignIn({
    claudeExecutable: fakeClaude(),
    chatgpt: { start: async () => Promise.reject(new Error("unused")), reload: async () => {} },
    save: async (p, t) => void saved.push([p, t]),
    open: () => {},
  });
  const { id, state } = await s.start("claude-subscription", false);
  expect(state).toEqual({
    phase: "waiting",
    url: "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y",
    canPasteCode: true,
  });
  s.submitCode(id, " abc#123\n");
  const done = await until(() => s.status(id), "done");
  expect(done).toEqual({ phase: "done", provider: "claude-subscription" });
  expect(JSON.stringify(done)).not.toContain("sk-ant");
  expect(saved).toEqual([["claude-subscription", TOKEN]]);
});

test("Claude: Claude Code stopping without a token is a failure that says why", async () => {
  const s = new SubscriptionSignIn({
    claudeExecutable: fakeClaude(),
    chatgpt: { start: async () => Promise.reject(new Error("unused")), reload: async () => {} },
    save: async () => {},
    open: () => {},
  });
  const { id } = await s.start("claude-subscription", false);
  s.submitCode(id, "bad");
  const failed = await until(() => s.status(id), "failed");
  expect(failed.phase).toBe("failed");
  expect((failed as { error: string }).error).toContain("wrong code");
});

test("Claude: a code Claude Code refuses (it waits for Enter to retry) fails the sign-in with its reason", async () => {
  const s = new SubscriptionSignIn({
    claudeExecutable: fakeClaude(),
    chatgpt: { start: async () => Promise.reject(new Error("unused")), reload: async () => {} },
    save: async () => {},
    open: () => {},
  });
  const { id } = await s.start("claude-subscription", false);
  s.submitCode(id, "nope");
  expect(await until(() => s.status(id), "failed")).toEqual({
    phase: "failed",
    error: "That code wasn't accepted. Sign in again to get a new code.",
  });
});

test("ChatGPT: from another device, the page and the code to type; when done, the plan and its model are saved", async () => {
  let finish!: (v: { models: string[]; defaultModel?: string }) => void;
  const saved: unknown[] = [];
  let method: RegExp | undefined;
  let reloaded = 0;
  const s = new SubscriptionSignIn({
    claudeExecutable: "/usr/bin/false",
    chatgpt: {
      start: async (m) => {
        method = m;
        return {
          url: "https://auth.openai.com/codex/device",
          instructions: "Enter code: ABCD-1234",
          finished: new Promise((r) => (finish = r)),
          stop() {},
        };
      },
      reload: async () => void reloaded++,
    },
    save: async (...a) => void saved.push(a),
    open: () => {
      throw new Error("not on this Mac");
    },
  });
  const { id, state } = await s.start("chatgpt-subscription", false);
  expect(method?.test("ChatGPT Pro/Plus (headless)")).toBe(true);
  expect(state).toEqual({ phase: "waiting", url: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", canPasteCode: false });
  finish({ models: ["gpt-a", "gpt-b"], defaultModel: "gpt-b" });
  expect(await until(() => s.status(id), "done")).toEqual({ phase: "done", provider: "chatgpt-subscription", model: "gpt-b" });
  expect(saved).toEqual([["chatgpt-subscription", undefined, "gpt-b"]]);
  expect(reloaded).toBe(1);
});

test("terminal output becomes plain text", () => {
  expect(plainText("\x1b]0;title\x07\x1b[1mHi\x1b[0m \x1b[?25lthere\x1b[2K")).toBe("Hi there");
});

test("a waiting sign-in keeps a hosted machine awake (the person is away on the sign-in page) until it ends", async () => {
  const holds: string[] = [];
  let released = 0;
  let finish!: (v: { models: string[]; defaultModel?: string }) => void;
  const s = new SubscriptionSignIn({
    claudeExecutable: fakeClaude(),
    chatgpt: {
      start: async () => ({
        url: "https://auth.openai.com/codex/device",
        instructions: "Enter code: ABCD-1234",
        finished: new Promise((r) => (finish = r)),
        stop() {},
      }),
      reload: async () => {},
    },
    save: async () => {},
    open: () => {},
    hold: (reason) => {
      holds.push(reason);
      return () => void released++;
    },
  });
  // Claude: held from the link until the token is saved.
  const claude = await s.start("claude-subscription", false);
  expect(holds).toEqual(["signing in (claude-subscription)"]);
  expect(released).toBe(0);
  s.submitCode(claude.id, "abc#123");
  await until(() => s.status(claude.id), "done");
  await Bun.sleep(10);
  expect(released).toBe(1);
  // ChatGPT: held until OpenCode says it's done; a new sign-in started meanwhile ends (and releases) the old one.
  const first = await s.start("chatgpt-subscription", false);
  expect(holds.length).toBe(2);
  await s.start("chatgpt-subscription", false);
  await Bun.sleep(10);
  expect(released).toBe(2);
  expect(() => s.status(first.id)).toThrow("No such sign-in");
  finish({ models: ["gpt-a"] });
  await Bun.sleep(50);
  expect(released).toBe(3);
  expect(holds.length).toBe(3);
});
