// The CLI's prompts (UX 16): hidden input echoes nothing, backspace edits, and a model token's provider is told
// only from forms that can't be another's.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ask, type PromptInput } from "../../src/cli/prompt.ts";
import { guessProvider, modelTokenTarget } from "../../src/cli/model-token.ts";
import { untilWithZone } from "../../src/cli/welcome.ts";

function terminal() {
  const e = new EventEmitter();
  const modes: boolean[] = [];
  const input: PromptInput = {
    isTTY: true,
    setRawMode: (raw) => modes.push(raw),
    on: (ev, l) => e.on(ev, l),
    off: (ev, l) => e.off(ev, l),
    resume: () => {},
    pause: () => {},
  };
  let written = "";
  return {
    input,
    output: { write: (s: string) => (written += s) },
    type: (s: string) => e.emit("data", Buffer.from(s)),
    modes,
    written: () => written,
  };
}

describe("ask", () => {
  test("hidden: nothing typed shows, backspace edits, Enter ends; the terminal goes back to normal", async () => {
    const term = terminal();
    const answer = ask("Passcode: ", { hidden: true, input: term.input, output: term.output });
    term.type("12x");
    term.type("\u007f34\r");
    expect(await answer).toBe("1234");
    expect(term.written()).toBe("Passcode: \n");
    expect(term.modes).toEqual([true, false]);
  });

  test("visible: what's typed is echoed", async () => {
    const term = terminal();
    const answer = ask("Code: ", { input: term.input, output: term.output });
    term.type("123456\n");
    expect(await answer).toBe("123456");
    expect(term.written()).toBe("Code: 123456\n");
  });

  test("Ctrl-C quits; Ctrl-D on an empty line is no answer", async () => {
    const term = terminal();
    let exited: number | undefined;
    const quit = ask("x: ", { input: term.input, output: term.output, exit: (c) => void (exited = c) });
    term.type("ab\u0003");
    expect(await quit).toBeUndefined();
    expect(exited).toBe(130);
    const term2 = terminal();
    const eof = ask("x: ", { input: term2.input, output: term2.output });
    term2.type("\u0004");
    expect(await eof).toBeUndefined();
  });
});

describe("the model token's provider", () => {
  test("told from the token only where its form is unambiguous", () => {
    expect(guessProvider("sk-ant-oat01-abc")).toBe("claude-subscription");
    expect(guessProvider("sk-ant-api03-abc")).toBe("anthropic");
    expect(guessProvider("sk-or-v1-abc")).toBe("openrouter");
    expect(guessProvider("AIzaSyabc")).toBe("google");
    expect(guessProvider("sk-abc")).toBeUndefined();
  });

  test("settings.json's provider (and its models) win over a guess; --provider over both", () => {
    const saved = { provider: "anthropic" as const, model: "claude-opus-5-5", fastModel: "" };
    expect(modelTokenTarget({ saved, token: "sk-ant-oat01-x" })).toEqual({ provider: "anthropic", model: "claude-opus-5-5" });
    expect(modelTokenTarget({ saved, provider: "claude-subscription", token: "x" })).toEqual({ provider: "claude-subscription" });
    // The free models take no token: a token means another provider.
    expect(modelTokenTarget({ saved: { provider: "opencode-free" }, token: "sk-ant-oat01-x" })).toEqual({
      provider: "claude-subscription",
    });
    expect(modelTokenTarget({ saved: undefined, token: "mystery" })).toMatchObject({ error: expect.stringContaining("--provider") });
  });
});

test("expiry times carry their zone, and their date when it isn't today", () => {
  const at = Date.UTC(2026, 10, 12, 15, 4);
  expect(untilWithZone(at, "UTC", at - 3_600_000)).toBe("3:04 PM UTC");
  expect(untilWithZone(at, "UTC", at - 24 * 3_600_000)).toBe("Nov 12 at 3:04 PM UTC");
});
