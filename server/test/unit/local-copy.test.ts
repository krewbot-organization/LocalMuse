// The Mac's read-only local copy after a move to the cloud (the cloud's §7.7): erased once its 7 days are over, by
// the server's start or, in Connect mode where no server runs, by the Mac app's `krewbot erase-local-copy`.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../src/core/paths.ts";
import { openDatabase } from "../../src/db/database.ts";
import { eraseExpiredLocalCopy, localCopyExpired } from "../../src/migration/local-copy.ts";
import { FileSecretStore } from "../../src/secrets/secret-store.ts";
import { seedLocalCopy } from "../support/seed-local-copy.ts";

const DAY = 86_400_000;
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function home() {
  const h = mkdtempSync(join(tmpdir(), "krewbot-local-copy-"));
  homes.push(h);
  const dataDir = join(h, "Library/Application Support/KrewBot");
  const userDir = join(h, "KrewBot");
  const secrets = () => new FileSecretStore(join(dataDir, "secrets.json"), Buffer.alloc(32, 7));
  return { h, dataDir, userDir, secrets, db: resolvePaths(dataDir, userDir).db };
}

test("a local copy is kept 7 days from the move, then it's over", () => {
  const t = Date.now();
  expect(localCopyExpired(undefined, t)).toBe(false);
  expect(localCopyExpired(t - 7 * DAY + 1, t)).toBe(false);
  expect(localCopyExpired(t - 7 * DAY, t)).toBe(true);
});

test("erases the local copy only once its days are over; a data folder without a move is left alone", async () => {
  const a = home();
  expect(await eraseExpiredLocalCopy({ ...a, home: a.h })).toBe("none"); // no KrewBot here at all

  const now = Date.now();
  seedLocalCopy(a.dataDir, a.userDir, now - 6 * DAY);
  await a.secrets().set("identity", "the assistant's key");
  expect(await eraseExpiredLocalCopy({ ...a, home: a.h, now })).toBe("kept");
  expect(existsSync(a.db)).toBe(true);

  expect(await eraseExpiredLocalCopy({ ...a, home: a.h, now: now + 2 * DAY })).toBe("erased");
  expect(existsSync(a.db)).toBe(false);
  expect(existsSync(join(a.userDir, "memory"))).toBe(false);

  // A Mac that ran its own KrewBot and never moved (Connect mode to another server): kept as it is.
  const b = home();
  mkdirSync(b.dataDir, { recursive: true });
  openDatabase(b.db).close();
  expect(await eraseExpiredLocalCopy({ ...b, home: b.h, now: now + 30 * DAY })).toBe("none");
  expect(existsSync(b.db)).toBe(true);
});

test("`krewbot erase-local-copy`, as the Mac app runs it at launch in Connect mode", async () => {
  const a = home();
  seedLocalCopy(a.dataDir, a.userDir, Date.now() - 8 * DAY);
  const run = Bun.spawn(["bun", "run", "src/main.ts", "erase-local-copy"], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      ...process.env,
      HOME: a.h,
      KREWBOT_DATA_DIR: a.dataDir,
      KREWBOT_USER_DIR: a.userDir,
      KREWBOT_SECRETS: "file",
      KREWBOT_SECRET_KEY: "x".repeat(43),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await run.exited).toBe(0);
  expect(await new Response(run.stdout).text()).toContain("local copy: erased");
  expect(existsSync(a.db)).toBe(false);
});
