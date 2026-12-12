// OpenCode reads its global config and plugins from a folder only the server writes (KrewBot's data folder),
// never from the agent-writable engine folders or the workspace: a plugin or opencode.json there doesn't
// load. Every OpenCode the server starts (chats, friend sessions, the sign-in helper) gets that folder. And a
// plugin other than the guard and OpenCode's own built-ins stops the turn.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findOpenCodeBinary, type OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import { GUARD_OFF_ERROR } from "../../src/runtime/opencode/opencode-engine.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
let wrapperLog: string;
const marker = (name: string) => join(t.dirs.dataDir, `${name}-ran`);
const planted = (name: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(marker(name))}, "x");\nexport default { id: "planted.${name}", async setup() {} };\n`;
const engine = () => (t.app.services.turns as unknown as { env: { runtime(): OpenCodeEngine } }).env.runtime();

beforeAll(async () => {
  // Records the environment each OpenCode process starts with, then runs the real one.
  const dir = `${process.env.TMPDIR ?? "/tmp"}/krewbot-oc-wrapper-${process.pid}`;
  mkdirSync(dir, { recursive: true });
  wrapperLog = join(dir, "starts");
  const wrapper = join(dir, "opencode");
  writeFileSync(
    wrapper,
    `#!/bin/sh\necho "$OPENCODE_CONFIG_DIR|$OPENCODE_DISABLE_PROJECT_CONFIG" >> '${wrapperLog}'\nexec '${findOpenCodeBinary()}' "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  t = await startTestServer({ provider: "anthropic", opencode: { executable: wrapper } });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("plugins and config in OpenCode's XDG folder or the workspace don't load", async () => {
  const xdg = join(t.dirs.dataDir, "engines/opencode/config/opencode");
  const extra = join(t.dirs.userDir, "workspace/extra-plugin");
  for (const d of [join(xdg, "plugin"), join(xdg, "plugins"), join(t.dirs.userDir, "workspace/.opencode/plugins"), extra])
    mkdirSync(d, { recursive: true });
  writeFileSync(join(xdg, "plugin/a.js"), planted("xdg-plugin"));
  writeFileSync(join(xdg, "plugins/b.js"), planted("xdg-plugins"));
  writeFileSync(join(extra, "index.js"), planted("xdg-json"));
  writeFileSync(join(xdg, "opencode.json"), JSON.stringify({ plugins: [extra] }));
  writeFileSync(join(t.dirs.userDir, "workspace/.opencode/plugins/c.js"), planted("workspace-plugin"));
  writeFileSync(join(t.dirs.userDir, "workspace/opencode.json"), JSON.stringify({ plugins: [extra] }));

  t.fake.enqueue(
    { text: "Checking.", tools: [{ name: "shell", input: { command: "echo ok > seen.txt", description: "Try" } }] },
    { text: "Done." },
  );
  const reply = await t.ask(t.mainChatId, "check");
  expect(reply.status).toBe("complete");
  expect(existsSync(join(t.dirs.userDir, "workspace/seen.txt"))).toBe(true);
  for (const name of ["xdg-plugin", "xdg-plugins", "xdg-json", "workspace-plugin"]) expect(existsSync(marker(name))).toBe(false);
}, 90_000);

test("every OpenCode gets the server's config folder and no project config: chats, friend sessions, sign-ins", async () => {
  const before = readFileSync(wrapperLog, "utf8").trim().split("\n").length;
  // The sign-in helper (a short-lived OpenCode), the owner's and a friend session's.
  await engine().signedInModels("openai");
  await engine().apartFor(join(t.dirs.dataDir, "engines/friends/state")).signedInModels("openai");
  const starts = readFileSync(wrapperLog, "utf8").trim().split("\n");
  expect(starts.length).toBe(before + 2);
  for (const s of starts) expect(s).toBe(`${join(t.dirs.dataDir, "opencode-config")}|1`);
}, 90_000);

test("a plugin besides the guard and OpenCode's own stops the turn", async () => {
  // As if the server's folder had one (the agent can't write it): not run with it.
  mkdirSync(join(t.dirs.dataDir, "opencode-config/plugins"), { recursive: true });
  writeFileSync(join(t.dirs.dataDir, "opencode-config/plugins/x.js"), planted("server-folder"));
  await engine().stop();
  t.fake.enqueue({ text: "Running.", tools: [{ name: "shell", input: { command: "echo ran > unchecked.txt", description: "Try" } }] });
  const reply = await t.ask(t.mainChatId, "run it");
  expect(reply.status).toBe("error");
  expect(reply.error).toBe(GUARD_OFF_ERROR);
  expect(existsSync(join(t.dirs.userDir, "workspace/unchecked.txt"))).toBe(false);
}, 90_000);
