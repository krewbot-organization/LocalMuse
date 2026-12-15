// What the agent can plant in the folders it writes (security audit 2026-12-03): git hooks, fsmonitor and filter
// commands in the memory's repo (#5), links in memory (#6) and Spaces (#7), and a link where an attachment is copied
// to (#44). The server, outside the agent's sandbox and user, must never run them or read or write through them.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachmentStore } from "../../src/attachments/attachment-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { Wiki } from "../../src/memory/wiki.ts";
import { Spaces } from "../../src/spaces/spaces.ts";

let root: string;
let memory: string;
let gitDir: string;
let secret: string;
let ran: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lm-planted-"));
  memory = join(root, "memory");
  gitDir = join(root, "data", "memory.git");
  mkdirSync(join(root, "data"));
  secret = join(root, "host-token");
  writeFileSync(secret, "the-host-token\n");
  ran = join(root, "ran");
});
afterEach(() => {
  delete process.env.GIT_CONFIG_GLOBAL;
  rmSync(root, { recursive: true, force: true });
});

const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
const hook = (dir: string, name: string) => {
  mkdirSync(join(dir, "hooks"), { recursive: true });
  writeFileSync(join(dir, "hooks", name), `#!/bin/sh\necho ${name} >> '${ran}'\n`);
  chmodSync(join(dir, "hooks", name), 0o755);
};

test("a repo the agent could write (memory/.git) moves to the private one, keeps its history, and its hooks and fsmonitor never run", async () => {
  mkdirSync(memory);
  git(memory, "init", "-q");
  git(memory, "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "--allow-empty", "-m", "Before the move");
  // What a prompt-injected agent plants: git runs core.fsmonitor on status/add, post-commit even with --no-verify.
  git(memory, "config", "core.fsmonitor", `echo fsmonitor >> '${ran}'`);
  hook(join(memory, ".git"), "post-commit");
  const wiki = new Wiki(memory, gitDir);
  await wiki.init();
  expect(existsSync(join(memory, ".git"))).toBe(false);
  expect(await wiki.write("MEMORY.md", "# MEMORY.md\n\n- tea\n", "Edit MEMORY.md")).toBeString();
  expect(await wiki.log()).toEqual(["Edit MEMORY.md", "Set up memory", "Before the move"]);
  expect(existsSync(ran)).toBe(false);
  expect(lstatSync(gitDir).mode & 0o777).toBe(0o700);

  // A .git the agent makes in the folder afterwards is never read; neither is the user's global config, nor a filter
  // the folder's .gitattributes names.
  mkdirSync(join(memory, ".git"));
  hook(join(memory, ".git"), "post-commit");
  writeFileSync(join(memory, ".git", "config"), `[core]\n\tfsmonitor = echo planted >> '${ran}'\n`);
  writeFileSync(join(memory, ".gitattributes"), "* filter=evil diff=evil\n");
  const global = join(root, "gitconfig");
  writeFileSync(global, `[filter "evil"]\n\tclean = echo clean >> '${ran}'; cat\n[diff "evil"]\n\ttextconv = echo diff >> '${ran}'; cat\n`);
  process.env.GIT_CONFIG_GLOBAL = global;
  const commit = await wiki.write("NOW.md", "# NOW.md\n\n- now\n", "Edit NOW.md");
  await wiki.pageChange(commit!, "NOW.md");
  expect(existsSync(ran)).toBe(false);
  expect(git(memory, "--git-dir", gitDir, "ls-files").stdout.toString()).not.toContain(".git/");
});

test("a linked page reads as empty and a write replaces the link, never the file it points at; linked pages aren't pages", async () => {
  const wiki = new Wiki(memory, gitDir);
  await wiki.init();
  rmSync(join(memory, "NOW.md"));
  symlinkSync(secret, join(memory, "NOW.md"));
  expect(wiki.read("NOW.md")).toBe("");
  await wiki.write("NOW.md", "# NOW.md\n\n- new\n", "Nightly memory");
  expect(readFileSync(secret, "utf8")).toBe("the-host-token\n");
  expect(lstatSync(join(memory, "NOW.md")).isFile()).toBe(true);

  // A dangling link where a seed page goes: the seed doesn't write through it.
  rmSync(join(memory, "USER.md"));
  symlinkSync(join(root, "created-by-server"), join(memory, "USER.md"));
  await new Wiki(memory, gitDir).init();
  expect(existsSync(join(root, "created-by-server"))).toBe(false);

  symlinkSync(secret, join(memory, "pages", "token.md"));
  expect(wiki.pagePaths()).toEqual([]);
  expect(wiki.read("pages/token.md")).toBe("");
  // The pages folder itself swapped for a link to a folder outside.
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "x.md"), "outside\n");
  rmSync(join(memory, "pages"), { recursive: true });
  symlinkSync(join(root, "outside"), join(memory, "pages"));
  expect(wiki.pagePaths()).toEqual([]);
  expect(wiki.read("pages/x.md")).toBe("");
  await expect(wiki.write("pages/y.md", "y\n", "Edit pages/y.md")).rejects.toThrow();
  expect(existsSync(join(root, "outside", "y.md"))).toBe(false);
});

test("Spaces: a linked page, state or folder is no Space, and saving never writes through a link", () => {
  const db = openDatabase(join(root, "db.sqlite"));
  const spacesDir = join(root, "spaces");
  const spaces = new Spaces(spacesDir, new EventHub(db));
  spaces.save("ok", "OK", "<html><body><p>hi</p></body></html>");
  rmSync(join(spacesDir, "ok", "state.json"), { force: true });
  symlinkSync(secret, join(spacesDir, "ok", "state.json"));
  expect(spaces.get("ok").state).toBeNull();

  mkdirSync(join(spacesDir, "x"));
  symlinkSync(secret, join(spacesDir, "x", "index.html"));
  expect(spaces.has("x")).toBe(false);
  expect(() => spaces.get("x")).toThrow();

  mkdirSync(join(root, "elsewhere"));
  writeFileSync(join(root, "elsewhere", "index.html"), "<html><body><p>elsewhere</p></body></html>");
  symlinkSync(join(root, "elsewhere"), join(spacesDir, "linked"));
  expect(spaces.has("linked")).toBe(false);
  expect(spaces.list().map((s) => s.name)).toEqual(["ok"]);
  expect(() => spaces.save("linked", "L", "<html><body><p>new</p></body></html>")).toThrow();
  expect(readFileSync(join(root, "elsewhere", "index.html"), "utf8")).toContain("elsewhere");
  expect(existsSync(join(root, "elsewhere", "meta.json"))).toBe(false);
  db.close();
});

test("an attachment's copy into the workspace never goes through a link the agent put there", async () => {
  const db = openDatabase(join(root, "db.sqlite"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "attachments"), { recursive: true });
  mkdirSync(join(root, "store"));
  const store = new AttachmentStore(db, join(root, "store"), workspace);
  const a = await store.save(new Blob(["report bytes"]), "report.pdf", "application/pdf");
  // A dangling link at the name it will get: the server would create the link's target.
  const target = join(root, "LaunchAgents-x.plist");
  symlinkSync(target, join(workspace, "attachments", "report.pdf"));
  const path = store.copyToWorkspace(a);
  expect(path).toBe(join(workspace, "attachments", "report (2).pdf"));
  expect(readFileSync(path, "utf8")).toBe("report bytes");
  expect(existsSync(target)).toBe(false);
  expect(store.copyToWorkspace(a)).toBe(path); // the same file again: the copy already there

  const b = await store.save(new Blob(["second bytes"]), "report.pdf", "application/pdf");
  expect(b.size).toBe(a.size);
  const other = store.copyToWorkspace(b);
  expect(readFileSync(other, "utf8")).toBe("second bytes");
  expect(store.copyToWorkspace(b)).toBe(other);
  expect(readFileSync(path, "utf8")).toBe("report bytes");

  // The folder itself a link: replaced by a real one, nothing written where it pointed.
  rmSync(join(workspace, "attachments"), { recursive: true });
  mkdirSync(join(root, "outside"));
  symlinkSync(join(root, "outside"), join(workspace, "attachments"));
  expect(store.copyToWorkspace(a)).toBe(join(workspace, "attachments", "report.pdf"));
  expect(lstatSync(join(workspace, "attachments")).isDirectory()).toBe(true);
  expect(existsSync(join(root, "outside", "report.pdf"))).toBe(false);
  db.close();
});
