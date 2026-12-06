// The logins pack (design §14, browser machine): only the login files, never the cache, history or Singleton* locks;
// taken only if newer; checked before it's unpacked.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedMember, packProfile, pendingCookies, takePack, unpackInto } from "../../src/browser/logins-pack.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-pack-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function profile(name: string) {
  const p = join(dir, name);
  mkdirSync(join(p, "Default", "IndexedDB", "http_localhost_8765.indexeddb.leveldb"), { recursive: true });
  mkdirSync(join(p, "Default", "Cache"), { recursive: true });
  writeFileSync(join(p, "Local State"), "{}");
  writeFileSync(join(p, "Default", "Cookies"), "cookies");
  writeFileSync(join(p, "Default", "LocalStorage"), "token v1");
  writeFileSync(join(p, "Default", "IndexedDB", "http_localhost_8765.indexeddb.leveldb", "000003.log"), "idb v1");
  writeFileSync(join(p, "Default", "Cache", "data_0"), "cache");
  writeFileSync(join(p, "Default", "History"), "history");
  writeFileSync(join(p, "SingletonLock"), "host-1");
  writeFileSync(join(p, "SingletonCookie"), "1");
  return p;
}

const tarOf = async (p: string, version: number, cookies: unknown[] = []) => {
  const { stream, done } = packProfile(p, { version, cookies: cookies as never }, join(dir, `scratch-${version}`));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  await done;
  return bytes;
};
const list = (bytes: Uint8Array) => {
  const f = join(dir, `l-${Math.random()}.tar`);
  writeFileSync(f, bytes);
  return Bun.spawnSync(["tar", "-tf", f]).stdout.toString().split("\n").filter(Boolean).sort();
};

test("packs the login files and its meta only", async () => {
  const names = list(await tarOf(profile("a"), 1));
  expect(names.some((n) => /Singleton|Cache|History/.test(n))).toBe(false);
  for (const n of ["Local State", "Default/Cookies", "Default/LocalStorage", "krewbot-logins.json"]) expect(names).toContain(n);
  expect(names.some((n) => n.includes("IndexedDB/http_localhost_8765.indexeddb.leveldb/000003.log"))).toBe(true);
  expect(existsSync(join(dir, "a", "krewbot-logins.json"))).toBe(false);
});

test("unpacks over there and back here, newer only; the cookies wait for the next launch, once", async () => {
  const a = profile("b");
  const remote = join(dir, "remote");
  const meta = await unpackInto(
    new Response(await tarOf(a, 4, [{ name: "sess", value: "s4", domain: "localhost", path: "/", session: true }])).body,
    remote,
  );
  expect(meta.version).toBe(4);
  expect(meta.cookies[0]!.value).toBe("s4");
  expect(readFileSync(join(remote, "Default", "LocalStorage"), "utf8")).toBe("token v1");
  writeFileSync(join(remote, "Default", "LocalStorage"), "token v2");
  const back = await tarOf(remote, 5, [{ name: "sess", value: "s5", domain: "localhost", path: "/", session: true }]);
  expect(await takePack(new Response(back).body, a, 5, join(dir, "in"))).toEqual({ taken: false, reason: "stale", version: 5, local: 5 });
  expect(readFileSync(join(a, "Default", "LocalStorage"), "utf8")).toBe("token v1");
  expect(await takePack(new Response(back).body, a, 4, join(dir, "in"))).toEqual({ taken: true, version: 5 });
  expect(readFileSync(join(a, "Default", "LocalStorage"), "utf8")).toBe("token v2");
  // The rest of the profile stays.
  expect(readFileSync(join(a, "Default", "History"), "utf8")).toBe("history");
  expect(pendingCookies(a, true).map((c) => c.value)).toEqual(["s5"]);
  expect(pendingCookies(a)).toEqual([]);
});

test("a pack with a link or a name outside the list is refused, and nothing in the profile changes", async () => {
  const evil = join(dir, "evil");
  mkdirSync(join(evil, "Default"), { recursive: true });
  writeFileSync(join(evil, "krewbot-logins.json"), JSON.stringify({ version: 99, cookies: [] }));
  symlinkSync("/etc", join(evil, "Default", "Cookies"));
  const t1 = join(dir, "evil1.tar");
  Bun.spawnSync(["tar", "-cf", t1, "-C", evil, "Default/Cookies", "krewbot-logins.json"]);
  const target = profile("target");
  await expect(takePack(Bun.file(t1).stream(), target, 1, join(dir, "in"))).rejects.toThrow("only files and folders");
  writeFileSync(join(evil, "authorized_keys"), "x");
  const t2 = join(dir, "evil2.tar");
  Bun.spawnSync(["tar", "-cf", t2, "-C", evil, "authorized_keys", "krewbot-logins.json"]);
  await expect(takePack(Bun.file(t2).stream(), target, 1, join(dir, "in"))).rejects.toThrow("may not hold");
  expect(readFileSync(join(target, "Default", "Cookies"), "utf8")).toBe("cookies");
  expect(allowedMember("Default/../../x")).toBe(false);
  expect(allowedMember("Default/IndexedDB/../../../x")).toBe(false);
  expect(allowedMember("/Default/Cookies")).toBe(false);
  expect(allowedMember("Default/IndexedDB/a/b")).toBe(true);
});
