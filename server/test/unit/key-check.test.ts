// A pasted key is tried before it's saved: only a clear refusal stops it (runtime/key-check.ts).
import { expect, test } from "bun:test";
import { keyRefused } from "../../src/runtime/key-check.ts";

const answering = (status: number, seen: string[] = []) =>
  (async (url: string | URL | Request) => {
    seen.push(String(url));
    return new Response("{}", { status });
  }) as unknown as typeof fetch;

test("a key the provider refuses is refused; one it takes, or an answer that isn't about the key, is kept", async () => {
  expect(await keyRefused("openai", "sk-wrong", answering(401))).toBe(true);
  expect(await keyRefused("anthropic", "sk-ant-wrong", answering(403))).toBe(true);
  expect(await keyRefused("google", "AIza-wrong", answering(400))).toBe(true);
  expect(await keyRefused("openai", "sk-right", answering(200))).toBe(false);
  expect(await keyRefused("openai", "sk-right", answering(400))).toBe(false); // only Google's 400 means the key
  expect(await keyRefused("openrouter", "sk-or", answering(500))).toBe(false);
});

test("an unreachable provider keeps the key; plans and keyless providers aren't tried", async () => {
  const down = (async () => {
    throw new Error("offline");
  }) as unknown as typeof fetch;
  expect(await keyRefused("google", "AIza", down)).toBe(false);
  const seen: string[] = [];
  expect(await keyRefused("claude-subscription", "t", answering(401, seen))).toBe(false);
  expect(await keyRefused("opencode-free", "t", answering(401, seen))).toBe(false);
  expect(seen).toEqual([]);
});

test("OpenRouter is tried on its key page (its model list is public)", async () => {
  const seen: string[] = [];
  await keyRefused("openrouter", "sk-or", answering(401, seen));
  expect(seen).toEqual(["https://openrouter.ai/api/v1/key"]);
});
