// KrewBot was LocalMuse (decisions of 2026-11-17, a clean break): nothing is read from the old names, but
// LocalMuse's private data folder stays off-limits to the agent, and an old Docker secret key name is refused
// with the new name instead of being ignored (which would leave the secrets unreadable).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { evaluate, type GuardContext } from "../../src/permissions/guard.ts";
import { secretKey } from "../../src/secrets/secret-store.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("LocalMuse's old data folder (database, certificates, host token) is off-limits like KrewBot's", () => {
  const ctx = (t.app.services.turns as unknown as { env: { guardContext(): GuardContext } }).env.guardContext();
  for (const dir of ["Library/Application Support/LocalMuse", ".local/share/localmuse"]) {
    const path = join(homedir(), dir, "host-token");
    expect(evaluate({ kind: "read", path }, ctx).tier).toBe("deny");
    expect(evaluate({ kind: "bash", command: `cat "${path}"` }, ctx).tier).toBe("deny");
  }
});

test("LOCALMUSE_SECRET_KEY is refused with its new name, not ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-key-"));
  expect(() => secretKey(dir, { LOCALMUSE_SECRET_KEY: "x" }, "/nonexistent")).toThrow("KREWBOT_SECRET_KEY");
  expect(secretKey(dir, { LOCALMUSE_SECRET_KEY: "x", KREWBOT_SECRET_KEY: "y" }, "/nonexistent").generated).toBe(false);
});

test("a Docker secret still named localmuse_key is refused with its new name", () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-key-"));
  writeFileSync(join(dir, "localmuse_key"), "x");
  expect(() => secretKey(dir, {}, join(dir, "krewbot_key"))).toThrow("krewbot_key");
  writeFileSync(join(dir, "krewbot_key"), "y");
  expect(secretKey(dir, {}, join(dir, "krewbot_key")).generated).toBe(false);
});
