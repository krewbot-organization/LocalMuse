import { expect, test } from "bun:test";
import { displayFailure, failureDetail, NETWORK_FAILURE_MESSAGE } from "../../src/core/errors.ts";
import { RpcRouter } from "../../src/rpc/router.ts";

const device = { id: "d1", name: "iPhone", kind: "iphone" } as never;

async function failWith(err: unknown) {
  const r = new RpcRouter().on("connectors.addAccount", () => {
    throw err;
  });
  const out = await r.dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "connectors.addAccount", params: { id: "c1" } }), {
    device,
  });
  return JSON.parse(out!).error as { message: string };
}

// The add-account card showed Bun's raw "ECONNRESET: The socket connection was closed unexpectedly…" (2026-12-01).
test("a dropped connection reads as one, not as Bun's socket error", async () => {
  const bun = Object.assign(
    new Error(
      "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
    ),
    { code: "ECONNRESET" },
  );
  expect((await failWith(bun)).message).toBe(NETWORK_FAILURE_MESSAGE);
  expect((await failWith(new Error("MCP error -32000: ECONNRESET"))).message).toBe(NETWORK_FAILURE_MESSAGE);
  expect((await failWith(new TypeError("fetch failed"))).message).toBe(NETWORK_FAILURE_MESSAGE);
});

test("other errors keep their own words", async () => {
  expect((await failWith(new Error("Composio didn't give a sign-in link for gmail"))).message).toBe(
    "Composio didn't give a sign-in link for gmail",
  );
});

test("actionable failures survive network-like wording", async () => {
  for (const reason of [
    "Unable to connect your account because admin consent is required",
    "Data fetch failed: HTTP 403, insufficient scopes",
  ]) {
    expect((await failWith(new Error(reason))).message).toBe(reason);
  }
});

test("a stored connector failure keeps its socket code and reads like the live failure", async () => {
  const err = Object.assign(new Error("Transport interrupted"), { code: "ECONNRESET" });
  expect(displayFailure(failureDetail(err))).toBe(NETWORK_FAILURE_MESSAGE);
  expect((await failWith(err)).message).toBe(NETWORK_FAILURE_MESSAGE);
});
