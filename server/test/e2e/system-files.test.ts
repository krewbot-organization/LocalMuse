import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const gitLog = (dir: string) =>
  Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "log", "--format=%s"], { cwd: dir })
    .stdout.toString()
    .trim()
    .split("\n");
const refused = (p: Promise<unknown>) => expect(p).rejects.toThrow();

describe("Library → System files (Mac, after Muse's Library)", () => {
  test("lists the assistant's folder a level at a time: folders first, hidden files and symlinks left out", async () => {
    const root = t.dirs.userDir;
    const outside = join(tmpdir(), `krewbot-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, "workspace", "elsewhere"));

    const { files } = await t.host.call("files.list", { path: "" });
    expect(files.map((f) => f.name)).toEqual(["memory", "skills", "spaces", "workspace"]);
    expect(files.every((f) => f.folder)).toBe(true);

    const memory = (await t.host.call("files.list", { path: "memory" })).files;
    expect(memory.map((f) => f.name)).toEqual(["pages", "INDEX.md", "MEMORY.md", "NOW.md", "SOUL.md", "USER.md"]);
    expect(memory[0]).toMatchObject({ path: "memory/pages", folder: true, items: 0 });
    expect(memory.find((f) => f.name === "SOUL.md")!.size).toBeGreaterThan(0);
    expect((await t.host.call("files.list", { path: "workspace" })).files.map((f) => f.name)).not.toContain("elsewhere");

    // Nothing outside the folder: no "..", no hidden files, no following a symlink out.
    await refused(t.host.call("files.list", { path: ".." }));
    await refused(t.host.call("files.list", { path: "memory/.git" }));
    await refused(t.host.call("files.get", { path: "memory/../../etc/passwd" }));
    await refused(t.host.call("files.list", { path: "workspace/elsewhere" }));
  });

  test("a text file opens and saves; a binary file and INDEX.md open read-only; a newer change refuses the save", async () => {
    const skill = join(t.dirs.userDir, "skills", "notes.md");
    writeFileSync(skill, "# Notes\n");
    writeFileSync(join(t.dirs.userDir, "workspace", "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));

    const opened = await t.host.call("files.get", { path: "skills/notes.md" });
    expect(opened).toMatchObject({ text: "# Notes\n", editable: true });
    const saved = await t.host.call("files.set", {
      path: "skills/notes.md",
      text: "# Notes\n\n- Ask first.\n",
      modifiedAt: opened.modifiedAt,
    });
    expect(readFileSync(skill, "utf8")).toBe("# Notes\n\n- Ask first.\n");
    expect(saved.text).toBe("# Notes\n\n- Ask first.\n");

    // The assistant changed it meanwhile: the save with the old time is refused, the file kept.
    writeFileSync(skill, "# Notes\n\n- Changed by the assistant.\n");
    utimesSync(skill, new Date(), new Date(Date.now() + 5_000));
    await refused(t.host.call("files.set", { path: "skills/notes.md", text: "mine", modifiedAt: saved.modifiedAt }));
    expect(readFileSync(skill, "utf8")).toBe("# Notes\n\n- Changed by the assistant.\n");

    expect(await t.host.call("files.get", { path: "workspace/photo.png" })).toMatchObject({ editable: false, size: 7 });
    expect((await t.host.call("files.get", { path: "workspace/photo.png" })).text).toBeUndefined();
    await refused(t.host.call("files.set", { path: "workspace/photo.png", text: "x" }));
    expect(await t.host.call("files.get", { path: "memory/INDEX.md" })).toMatchObject({ editable: false });
    await refused(t.host.call("files.set", { path: "memory/INDEX.md", text: "x" }));
    await refused(t.host.call("files.set", { path: "skills/missing.md", text: "x" }));
  });

  test("a memory page saved here is the user's edit: one commit, as on its card", async () => {
    const memory = join(t.dirs.userDir, "memory");
    const before = (await t.host.call("files.get", { path: "memory/USER.md" })).text!;
    await t.host.call("files.set", { path: "memory/USER.md", text: `${before}\n- Prefers window seats\n` });
    expect(gitLog(memory)[0]).toBe("Edit USER.md");
    expect((await t.host.call("memory.get", { page: "user" })).text).toContain("- Prefers window seats");
  });
});
