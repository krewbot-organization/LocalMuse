// A server's browser takes each site's logins from the user's Mac (design §14): the connected Mac app
// reads the site's cookies from the user's Chrome; they go into the server's browser before it opens.
import { afterAll, expect, test } from "bun:test";
import { lookup } from "node:dns/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/browser/actions.ts";
import { Browsers } from "../../src/browser/browsers.ts";
import { loginsFromMac, siteOf } from "../../src/browser/mac-logins.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";

const dir = mkdtempSync(join(tmpdir(), "mac-logins-"));
const browsers = new Browsers({ profileDir: join(dir, "profile"), events: new EventHub(openDatabase(join(dir, "db.sqlite"))) });
// "localtest.me" resolves to 127.0.0.1 and has a name a cookie can belong to (it needs DNS: skipped offline).
const online = await lookup("app.localtest.me", { family: 4 }).then(
  (a) => a.address === "127.0.0.1",
  () => false,
);
const site = Bun.serve({
  port: 0,
  fetch: (req) => {
    const user = /session=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    return new Response(`<title>Account</title><h1>${user ? `Welcome ${user}` : "Please log in"}</h1>`, {
      headers: { "content-type": "text/html" },
    });
  },
});
afterAll(async () => {
  await browsers.stop();
  site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("siteOf: the cookie site of a URL, nothing for addresses", () => {
  expect(siteOf("https://www.skyscanner.com/transport/flights")).toBe("skyscanner.com");
  expect(siteOf("http://127.0.0.1:8080/")).toBeUndefined();
  expect(siteOf("http://localhost:3000/")).toBeUndefined();
  expect(siteOf("not a url")).toBeUndefined();
});

test.if(online)(
  "with a Mac connected, the site's cookies come over before the page opens; without one, it opens anyway",
  async () => {
    const url = `http://app.localtest.me:${site.port}/account`;
    const mac = new MacBridge(5_000);
    // No Mac: nothing comes over, nothing fails.
    expect(await loginsFromMac(mac, browsers, url)).toBe(0);

    const asked: Record<string, unknown>[] = [];
    mac.register("mac1", ["mac_cookies_read"], (e: EventEnvelope) => {
      const call = e as unknown as { type: string; callId: string; args: Record<string, unknown> };
      asked.push(call.args);
      const cookie = {
        name: "session",
        value: "lee",
        domain: ".localtest.me",
        path: "/",
        expires: Date.now() / 1000 + 3600,
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      };
      queueMicrotask(() => mac.result("mac1", call.callId, { text: JSON.stringify([cookie]) }));
    });
    expect(await loginsFromMac(mac, browsers, url)).toBe(1);
    expect(asked).toEqual([{ site: "app.localtest.me" }]);
    const { page } = await browsers.openPage("chat", url);
    expect(await snapshot(page)).toContain('heading "Welcome lee"');

    // A Mac that can't read them (a denied Keychain prompt): the page still opens.
    mac.register("mac1", ["mac_cookies_read"], (e: EventEnvelope) => {
      const call = e as unknown as { callId: string };
      queueMicrotask(() => mac.result("mac1", call.callId, { text: "The user didn't allow it", isError: true }));
    });
    expect(await loginsFromMac(mac, browsers, url)).toBe(0);
  },
  60_000,
);
