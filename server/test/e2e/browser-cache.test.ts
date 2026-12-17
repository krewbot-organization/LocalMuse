import { Quotas } from "../../src/core/quotas.ts";
import { quotaTools } from "../../src/mcp/tools/quotas.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, textOf } from "../support/harness.ts";

test("hosted owner can clear disposable caches while preserving sign-ins and offline data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-test-"));
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  const t = await startTestServer({ onMac: false, policyFile });
  try {
    const profile = join(t.dirs.dataDir, "browser", "Default");
    const clear = async () => {
      t.fake.enqueue({ tools: [{ name: "mcp__krewbot__resource_clear_browser_cache", input: {} }] }, (req) => ({
        text: req.toolResults.at(-1)?.text ?? "No result",
      }));
      return textOf(await t.ask(t.mainChatId, "Clear the browser cache"));
    };
    const caches = ["Cache", "Code Cache", "GPUCache"];
    const keep = ["Network", "Local Storage", "Service Worker/CacheStorage", "IndexedDB", "Sessions"];
    for (const name of [...caches, ...keep]) {
      mkdirSync(join(profile, name), { recursive: true });
      writeFileSync(join(profile, name, "test"), "keep");
    }
    writeFileSync(join(profile, "Cookies"), "signed in");
    const { browsers, chats } = t.app.services;
    const hosted = () => true;
    const quotas = new Quotas({ hosted, volume: t.dirs.dataDir, storage: () => undefined });
    const tool = quotaTools(quotas, browsers, chats, hosted).find((x) => x.name === "resource_clear_browser_cache")!;
    const guest = (await t.host.call("chats.create", {})).chat.id;
    chats.setAsker(guest, "guest");
    for (const ctx of [
      { chatId: guest, ownerTurn: true },
      { chatId: t.mainChatId, ownerTurn: false },
    ]) {
      const result = await tool.handler({ ...ctx, timeZone: "UTC", turnId: "test" }, {});
      expect(result.isError).toBe(true);
      expect(existsSync(join(profile, "Cache", "test"))).toBe(true);
    }
    expect(await clear()).toContain("Cleared disposable browser caches");
    for (const name of caches) expect(existsSync(join(profile, name))).toBe(false);
    for (const name of keep) expect(existsSync(join(profile, name, "test"))).toBe(true);
    expect(existsSync(join(profile, "Cookies"))).toBe(true);
    expect(await clear()).toContain("Cleared disposable browser caches");
    symlinkSync(dir, join(profile, "Cache"));
    expect(await clear()).toContain("Could not finish");
    expect(existsSync(policyFile)).toBe(true);
  } finally {
    await t.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test("cleanup refuses an active browser and retains the login across a relaunch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-login-"));
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  const t = await startTestServer({ onMac: false, policyFile });
  const site = Bun.serve({ port: 0, fetch: () => new Response("<title>Shop</title>", { headers: { "content-type": "text/html" } }) });
  const url = `http://127.0.0.1:${site.port}/`;
  try {
    const b = t.app.services.browsers;
    const first = await b.openPage(t.mainChatId, url);
    await first.page.evaluate("() => {document.cookie='session=active; Max-Age=3600', localStorage.setItem('test','kept')}");
    await expect(b.clearCache()).rejects.toThrow("Close the open browsers first");
    expect(await first.page.title()).toBe("Shop");
    await b.close(first.id);
    await b.clearCache();
    const second = await b.openPage(t.mainChatId, url);
    expect(await second.page.evaluate("() => document.cookie")).toContain("session=active");
    expect(await second.page.evaluate("() => localStorage.getItem('test')")).toBe("kept");
    await b.close(second.id);
  } finally {
    site.stop(true);
    await t.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
