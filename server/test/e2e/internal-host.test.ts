// Security audit 2026-12-03 (#42): the browser's loopback guard reads the URL's text, so a page reaching this
// server by a name that resolves to 127.0.0.1 (DNS rebinding) or by 127.0.0.2 went unseen. The internal listener
// answers only requests naming 127.0.0.1 or localhost.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ onMac: false, configureModel: false });
}, 60_000);
afterAll(() => t?.stop(), 30_000);

const get = (path: string, host: string) => fetch(`${t.baseUrl}${path}`, { headers: { host } });

test("a request naming another host gets nothing; 127.0.0.1 and localhost do", async () => {
  const port = new URL(t.baseUrl).port;
  for (const host of [`rebind.attacker.example:${port}`, `127.0.0.2:${port}`, `[::ffff:7f00:1]:${port}`]) {
    expect((await get("/health", host)).status).toBe(403);
    expect((await get("/mcp", host)).status).toBe(403);
  }
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) expect((await get("/health", host)).status).toBe(200);
});
