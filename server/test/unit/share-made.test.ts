// The files the agent leaves the server out of are shared after a turn (container/share-files.sh; with the container's
// two users: container/smoke.ts): the agent could hold that up, so nothing waits for it for long.
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shareMade } from "../../src/core/engine-user.ts";
import type { Paths } from "../../src/core/paths.ts";

const script = join(import.meta.dir, "../../../container/share-files.sh");
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

test.skipIf(process.platform !== "linux")(
  "a private file or folder gets its owner's access for the group; a link's target doesn't",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-made-"));
    const outside = mkdtempSync(join(tmpdir(), "share-outside-"));
    try {
      for (const d of ["folder", ".ssh"]) mkdirSync(join(dir, d), { mode: 0o700 });
      for (const [name, m] of [
        ["folder/-odd 'name'.md", 0o600],
        ["readonly", 0o400],
        ["shown.md", 0o644],
        [".ssh/key", 0o600],
      ] as const) {
        writeFileSync(join(dir, name), "x");
        chmodSync(join(dir, name), m);
      }
      writeFileSync(join(outside, "secret"), "x", { mode: 0o600 });
      symlinkSync(join(outside, "secret"), join(dir, "link"));
      symlinkSync(outside, join(dir, "linked"));
      chmodSync(outside, 0o700);
      await shareMade({ userDir: dir } as Paths, "", process.getgid!(), 10_000, (_, d, gid) => ["sh", script, d, String(gid)])();
      expect(mode(join(dir, "folder"))).toBe("770");
      expect(mode(join(dir, "folder/-odd 'name'.md"))).toBe("660");
      expect(mode(join(dir, "readonly"))).toBe("440");
      expect(mode(join(dir, "shown.md"))).toBe("664");
      expect(mode(join(dir, ".ssh/key"))).toBe("600");
      expect(mode(join(outside, "secret"))).toBe("600");
      expect(mode(outside)).toBe("700");
      expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
    } finally {
      for (const d of [dir, outside]) rmSync(d, { recursive: true, force: true });
    }
  },
);

test("a turn that ends during another's run gets a run of its own, after it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "share-made-"));
  try {
    const share = shareMade({ userDir: dir } as Paths, "", 0, 5_000, () => ["sh", "-c", `sleep 0.2; echo run >> '${dir}/runs'`]);
    const first = share();
    await Bun.sleep(50);
    await Promise.all([share(), share()]);
    await first;
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("run\nrun\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run that hangs isn't waited for, nor started twice; one that can't start is no failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "share-made-"));
  try {
    let started = 0;
    const share = shareMade({ userDir: dir } as Paths, "", 0, 50, () => (started++, ["sleep", "1"]));
    const at = Date.now();
    await share();
    await share();
    expect(Date.now() - at).toBeLessThan(900);
    expect(started).toBe(1);
    await shareMade({ userDir: dir } as Paths, "", 0, 50, () => ["/no/such/command"])();
    expect(existsSync(dir)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
