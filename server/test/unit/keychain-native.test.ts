// The login Keychain through Security.framework (keychain-native.ts), on a Mac only: a throwaway service
// name, every item deleted afterwards. The values are made up.
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as native from "../../src/secrets/keychain-native.ts";
import { KeychainSecretStore } from "../../src/secrets/secret-store.ts";

const service = `KrewBot-test-${randomBytes(6).toString("hex")}`;

describe.skipIf(process.platform !== "darwin")("Keychain", () => {
  const store = new KeychainSecretStore(service);

  afterAll(async () => {
    for (const name of await store.list()) await store.delete(name);
  });

  test("a long value (an OAuth sign-in) comes back whole; the `security -i` way cut it at ~2 KB", async () => {
    const value = Buffer.from(JSON.stringify({ tokens: { access_token: "x".repeat(6000), refresh_token: "é✓".repeat(500) } })).toString(
      "base64",
    );
    await store.set("connector.long", value);
    expect(await store.get("connector.long")).toBe(value);
    expect(native.itemInfo(service, "connector.long")).toEqual({ exists: true, ours: true });
  });

  test("set again updates; delete removes; list names them", async () => {
    await store.set("a", "one");
    await store.set("a", "two");
    await store.set("b", "");
    expect(await store.get("a")).toBe("two");
    expect(await store.get("b")).toBe("");
    expect((await store.list()).sort()).toEqual(expect.arrayContaining(["a", "b"]));
    await store.delete("a");
    expect(await store.get("a")).toBeUndefined();
    await store.delete("a"); // already gone: fine
    expect(await store.get("never")).toBeUndefined();
  });

  test("an item the `security` tool wrote is read once through it and moved, without asking", async () => {
    const value = '{"k":"made-up"}';
    const p = Bun.spawn(["security", "-i"], { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    p.stdin.write(`add-generic-password -s "${service}" -a "legacy" -X "${Buffer.from(value).toString("hex")}"\n`);
    await p.stdin.end();
    expect(await p.exited).toBe(0);
    expect(native.itemInfo(service, "legacy")).toEqual({ exists: true, ours: false });

    expect(await Promise.all([store.get("legacy"), store.get("legacy")])).toEqual([value, value]);
    expect(native.itemInfo(service, "legacy")).toEqual({ exists: true, ours: true });
    expect(await store.get("legacy")).toBe(value);
  });
});
