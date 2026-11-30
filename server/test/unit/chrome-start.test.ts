// How long the server waits for Chrome to listen: a cloud Machine's first start, nothing cached, took 14 s, and the
// 15 s that was allowed failed a move's browser check on staging.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHROME_START_MS, debugPorts, leftoverDebugPort, waitForEndpoint, waitForPort } from "../../src/browser/chrome.ts";

test("a slow first start gets a minute, well past the 14 s a cold cloud Machine took", () => {
  expect(CHROME_START_MS).toBeGreaterThanOrEqual(60_000);
});

test("waits for DevToolsActivePort; past the deadline, or once Chrome exits, it says so", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chrome-start-"));
  try {
    const file = join(dir, "DevToolsActivePort");
    setTimeout(() => writeFileSync(file, "9222\n/devtools/browser/abc\n"), 300);
    expect(await waitForEndpoint(file, () => false, 5000)).toBe("ws://127.0.0.1:9222/devtools/browser/abc");
    const none = join(dir, "never");
    await expect(waitForEndpoint(none, () => false, 300)).rejects.toThrow("Chrome didn't start within 0 seconds");
    await expect(waitForEndpoint(none, () => true, 5000)).rejects.toThrow("Chrome exited before it was ready");
  } finally {
    await Bun.sleep(400);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Security review 2026-11-25: the port is picked at start but taken only at a launch, maybe hours later. A few
// are reserved and closed from the start; a launch takes the first free one, so one taken meanwhile neither
// stops Chrome nor opens a port the running engine's profile doesn't close.
test("DevTools ports: reserved and closed up front, the first free one used, a leftover Chrome's closed too", () => {
  const closed = [1];
  const next = debugPorts(closed, 7, 2);
  expect(closed.length).toBe(4);
  expect(closed.slice(0, 2)).toEqual([1, 7]);
  const [a, b] = closed.slice(2) as [number, number];
  expect(next()).toBe(a);
  const squatA = Bun.serve({ hostname: "127.0.0.1", port: a, fetch: () => new Response() });
  try {
    expect(next()).toBe(b);
    expect(closed.length).toBe(4); // nothing new: b was closed all along
    const squatB = Bun.serve({ hostname: "127.0.0.1", port: b, fetch: () => new Response() });
    try {
      const c = next();
      expect([a, b]).not.toContain(c);
      expect(closed.at(-1)).toBe(c);
    } finally {
      squatB.stop(true);
    }
  } finally {
    squatA.stop(true);
  }
});

test("the port a Chrome from an earlier run left in DevToolsActivePort", () => {
  const dir = mkdtempSync(join(tmpdir(), "chrome-left-"));
  try {
    expect(leftoverDebugPort(dir)).toBeUndefined();
    writeFileSync(join(dir, "DevToolsActivePort"), "52344\n/devtools/browser/x\n");
    expect(leftoverDebugPort(dir)).toBe(52344);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-11-26: Chrome writes DevToolsActivePort only for a port it picked, so on the server's pick every launch
// waited 60 s and failed (every browser test in CI). It's asked on its port instead.
describe("a Chrome on the server's port", () => {
  test("is ready once that port answers with its browser endpoint", async () => {
    let port = 0;
    const s = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (): Response => Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/abc` }),
    });
    port = s.port!;
    try {
      expect(await waitForPort(s.port!, () => false, 3000)).toBe(`ws://127.0.0.1:${s.port}/devtools/browser/abc`);
    } finally {
      s.stop(true);
    }
  });

  test("another port's or a page's endpoint isn't it", async () => {
    const s = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:1/devtools/page/x` }),
    });
    try {
      await expect(waitForPort(s.port!, () => false, 500)).rejects.toThrow("didn't start");
    } finally {
      s.stop(true);
    }
  });
});
