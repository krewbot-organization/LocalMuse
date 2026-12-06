// run_outside_sandbox's card says when the command would run scripts the assistant wrote in its workspace
// (security review 2026-12-06): `npm install` there runs package.json's scripts outside the sandbox, `make` the Makefile.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runsWorkspaceScripts } from "../../src/mcp/tools/outside-sandbox.ts";

let root: string;
let ws: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-ws-scripts-")));
  ws = join(root, "workspace");
  mkdirSync(join(ws, "app"), { recursive: true });
  writeFileSync(join(ws, "app", "package.json"), "{}");
  writeFileSync(join(ws, "Makefile"), "all:\n\techo hi\n");
  writeFileSync(join(ws, "build.sh"), "echo hi\n");
  writeFileSync(join(ws, "app", "setup.py"), "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("project tools and script files in the workspace are flagged", () => {
  for (const command of [
    "make",
    "make install",
    "cd app && npm install",
    "cd app && bun run build",
    "cd app && npx something",
    "cd app && pip install -e .",
    "cd app && python3 setup.py install",
    "./build.sh",
    "sh build.sh",
    "bash -lc './build.sh'",
  ])
    expect([command, runsWorkspaceScripts(command, ws)]).toEqual([command, true]);
});

test("commands that run nothing from the workspace aren't", () => {
  for (const command of [
    "brew install whisper-cpp",
    "npm install -g typescript",
    "echo hi > ~/Documents/x.txt",
    "cd /tmp && make",
    "cd app && ls",
    "ls -la",
    "rm -r ~/Downloads/old",
    "open ~/Documents/a.pdf",
  ])
    expect([command, runsWorkspaceScripts(command, ws)]).toEqual([command, false]);
});
