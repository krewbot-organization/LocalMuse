// Passcode tries sent together are checked one after another: each counts, and the wait starts after the fifth miss,
// for the owner's devices and for each guest on its own.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvGet, openDatabase } from "../../src/db/database.ts";
import { Passcode } from "../../src/security/passcode.ts";

test("a burst of wrong passcodes is counted exactly and locks after five", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-passcode-"));
  try {
    const db = openDatabase(join(dir, "krewbot.sqlite"));
    const passcode = new Passcode(db);
    await passcode.set("4821", undefined, "phone");
    const tries = Array.from({ length: 20 }, (_, i) =>
      passcode.verify(String(1000 + i), "phone").then(
        () => "in",
        (e: Error) => e.message,
      ),
    );
    const results = await Promise.all(tries);
    expect(results.filter((r) => r.startsWith("Wrong passcode"))).toHaveLength(4);
    expect(results.filter((r) => !r.startsWith("Wrong passcode"))).toHaveLength(16);
    expect(results).not.toContain("in");
    expect(Number(kvGet(db, "passcode.failures"))).toBe(5);
    // While waiting, even the right passcode doesn't get in.
    await expect(passcode.verify("4821", "phone")).rejects.toThrow();

    const guest = await Promise.all(
      Array.from({ length: 10 }, (_, i) => passcode.verify(String(2000 + i), "guest-phone", "g1").catch(() => {})),
    );
    expect(guest).toHaveLength(10);
    expect(Number(kvGet(db, "passcode.failures:g1"))).toBe(5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
