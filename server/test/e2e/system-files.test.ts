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
  test("a replacement with the same timestamp and length is a new revision", async () => {
    const path = "workspace/replaced.md";
    const file = join(t.dirs.userDir, path);
    writeFileSync(file, "first");
    const opened = await t.host.call("files.get", { path });
    writeFileSync(file, "other");
    utimesSync(file, new Date(), new Date(opened.modifiedAt));
    await refused(t.host.call("files.set", { path, text: "stale", modifiedAt: opened.modifiedAt, revision: opened.revision }));
    expect(readFileSync(file, "utf8")).toBe("other");
  });

  test("two saves of the same version have one winner", async () => {
    const path = "workspace/race.md";
    writeFileSync(join(t.dirs.userDir, path), "draft");
    const { modifiedAt } = await t.host.call("files.get", { path });
    const results = await Promise.allSettled(["first", "second"].map((text) => t.host.call("files.set", { path, text, modifiedAt })));
    const winners = results.filter((r) => r.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(winners[0]!.value).toEqual(await t.host.call("files.get", { path }));
    expect(winners[0]!.value.modifiedAt).not.toBe(modifiedAt);
  });

  test("lists the assistant's folder a level at a time: folders first, hidden files and symlinks left out", async () => {
    const root = t.dirs.userDir;
    const outside = join(tmpdir(), `krewbot-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(root, "workspace", "elsewhere"));

    const { files } = await t.host.call("files.list", { path: "" });
    expect(files.map((f) => f.name)).toEqual(["memory", "skills", "spaces", "storage", "workspace"]);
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

  test("any file, big ones included, downloads streamed (Quick Look, Save) and can be deleted", async () => {
    const token = readFileSync(t.app.hostTokenPath, "utf8");
    const get = (path: string, q = "") =>
      fetch(`${t.baseUrl}/files/${encodeURIComponent(path)}${q}`, { headers: { authorization: `Bearer ${token}` } });
    // A file bigger than files.get opens as text (1 MB), in the storage folder.
    const big = Buffer.alloc(3_000_000, 7);
    writeFileSync(join(t.dirs.userDir, "storage", "clip.mov"), big);
    const r = await get("storage/clip.mov", "?download");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("video/quicktime");
    expect(r.headers.get("content-length")).toBe(String(big.length));
    expect(r.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''clip.mov");
    // Shown, never run: an HTML or SVG file here can't script the server's origin (as attachments and Library files).
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("content-security-policy")).toBe("sandbox");
    expect(Buffer.from(await r.arrayBuffer()).equals(big)).toBe(true);
    expect((await get("storage/clip.mov")).headers.get("content-disposition")).toStartWith("inline;");

    // Nothing outside the folder, no hidden files, no folders, no token.
    expect((await get("../krewbot.sqlite")).status).toBe(400);
    expect((await get("memory/.git/HEAD")).status).toBe(400);
    expect((await get("storage/missing.mov")).status).toBe(404);
    expect((await get("storage")).status).toBe(400);
    expect((await fetch(`${t.baseUrl}/files/storage%2Fclip.mov`)).status).toBe(401);

    expect(await t.host.call("files.delete", { path: "storage/clip.mov" })).toEqual({ ok: true });
    expect((await t.host.call("files.list", { path: "storage" })).files).toEqual([]);
    await refused(t.host.call("files.delete", { path: "storage/clip.mov" }));
    await refused(t.host.call("files.delete", { path: "storage" }));
    // A memory page is the assistant's to forget, not deleted from here.
    await refused(t.host.call("files.delete", { path: "memory/USER.md" }));
    expect((await t.host.call("files.get", { path: "memory/USER.md" })).size).toBeGreaterThan(0);
  });

  test("delete and download never go through a symlink, and memory/ is judged as resolved", async () => {
    const token = readFileSync(t.app.hostTokenPath, "utf8");
    const root = t.dirs.userDir;
    // A link to a memory page, and one to a file elsewhere in the folder.
    writeFileSync(join(root, "workspace", "target.txt"), "keep");
    symlinkSync(join(root, "memory", "USER.md"), join(root, "storage", "user-link.md"));
    symlinkSync(join(root, "workspace", "target.txt"), join(root, "storage", "target-link.txt"));
    symlinkSync(join(root, "memory"), join(root, "storage", "mem"));
    for (const path of ["storage/user-link.md", "storage/target-link.txt", "storage/mem/USER.md"])
      await refused(t.host.call("files.delete", { path }));
    expect(readFileSync(join(root, "workspace", "target.txt"), "utf8")).toBe("keep");
    expect((await t.host.call("files.get", { path: "memory/USER.md" })).size).toBeGreaterThan(0);
    // Case-insensitive on the Mac: Memory/USER.md is the memory page.
    if (process.platform === "darwin") await refused(t.host.call("files.delete", { path: "Memory/USER.md" }));
    expect((await t.host.call("files.get", { path: "memory/USER.md" })).size).toBeGreaterThan(0);
    // The download refuses links too.
    const r = await fetch(`${t.baseUrl}/files/${encodeURIComponent("storage/target-link.txt")}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(400);
  });
});
