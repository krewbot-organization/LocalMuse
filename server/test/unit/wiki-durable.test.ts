// The wiki's commits are fsynced (objects, refs, index): a cloud Machine suspended, then stopped by an image rollout,
// lost its unwritten pages and the next boot found "refs/heads/main: reference broken" (staging).
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wiki } from "../../src/memory/wiki.ts";

/** A memory folder and its private history, side by side as in the data folder. */
const folders = (name: string) => {
  const root = mkdtempSync(join(tmpdir(), name));
  return { root, dir: join(root, "memory"), gitDir: join(root, "memory.git") };
};

const config = async (gitDir: string) => {
  const p = Bun.spawn(["git", "--git-dir", gitDir, "config", "--get", "core.fsync"], { stdout: "pipe" });
  return (await new Response(p.stdout).text()).trim();
};

test("a new wiki and one made before the setting both fsync what they commit", async () => {
  const { root, dir, gitDir } = folders("wiki-durable-");
  try {
    await new Wiki(dir, gitDir).init();
    expect(await config(gitDir)).toBe("added");
    Bun.spawnSync(["git", "--git-dir", gitDir, "config", "--unset", "core.fsync"]); // as a repo made before it
    expect(await config(gitDir)).toBe("");
    await new Wiki(dir, gitDir).init();
    expect(await config(gitDir)).toBe("added");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broken ref (a lost write): the repo set aside as memory.git.broken-<time>, kept; the pages committed again as one recovery commit", async () => {
  const { RECOVERY_COMMIT } = await import("../../src/memory/wiki.ts");
  const { root, dir, gitDir } = folders("wiki-broken-");
  try {
    const wiki = new Wiki(dir, gitDir);
    await wiki.init();
    await wiki.write("about-me.md", "# About me\n\nLikes tea.\n", "Learned something");
    writeFileSync(join(gitDir, "refs", "heads", "main"), ""); // as staging found it: "reference broken"
    const again = new Wiki(dir, gitDir, { now: () => Date.parse("2026-11-23T00:37:55Z") });
    await again.init();
    expect(again.historyOff).toBe(false);
    expect(existsSync(join(root, "memory.git.broken-2026-11-23T00-37-55-000Z", "HEAD"))).toBe(true);
    expect(await again.log()).toEqual([RECOVERY_COMMIT]);
    expect(readFileSync(join(dir, "about-me.md"), "utf8")).toContain("Likes tea.");
    // It works as before from here.
    expect(await again.write("log.md", "# Memory log\n\n- tea\n", "Noted")).toBeString();
    expect(await again.log()).toEqual(["Noted", RECOVERY_COMMIT]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repo that can't be mended: memory history off, the server's start goes on, the pages still read and written", async () => {
  const { root, dir, gitDir } = folders("wiki-off-");
  const path = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent"; // no git at all: neither the set-up nor the recovery can work
    const wiki = new Wiki(dir, gitDir);
    await wiki.init(); // doesn't throw
    expect(wiki.historyOff).toBe(true);
    expect(await wiki.write("about-me.md", "# About me\n\nx\n", "m")).toBeUndefined();
    expect(wiki.read("about-me.md")).toContain("x");
    expect(await wiki.log()).toEqual([]);
    expect(await wiki.pageHistory("about-me.md")).toEqual([]);
  } finally {
    process.env.PATH = path;
    rmSync(root, { recursive: true, force: true });
  }
});
