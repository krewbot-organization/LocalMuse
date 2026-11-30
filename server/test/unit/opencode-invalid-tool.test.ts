// OpenCode turns a tool call it can't use (a tool that doesn't exist, input that didn't parse) into a call
// to its own "invalid" tool, which runs nothing and only hands the error back to the model. Seen live: the
// guard took it for another service's tool and showed a "Use invalid" card; the agent read "queued as #5"
// and told the user their Space was waiting for approval, though nothing had been saved.
import { expect, test } from "bun:test";
import { evaluate } from "../../src/permissions/guard.ts";
import { toNeutralCall } from "../../src/runtime/opencode/opencode-engine.ts";

test("OpenCode's invalid tool runs without a card", () => {
  const call = toNeutralCall("invalid", { tool: "krewbot_status", error: "Model tried to call unavailable tool 'krewbot_status'." }, "/w");
  expect(call).toEqual({ kind: "safe" });
  expect(evaluate(call, { policy: {} as never, cwd: "/w" }).tier).toBe("allow");
});

test("a tool from another service still asks", () => {
  expect(evaluate(toNeutralCall("figma_export", {}, "/w"), { policy: {} as never, cwd: "/w" }).tier).toBe("ask");
});
