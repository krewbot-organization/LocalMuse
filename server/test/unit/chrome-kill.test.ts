// A hosted assistant's Chrome froze (2026-12-04): the server "stopped the browser engine", but one SIGTERM did nothing
// and its processes kept 1.3 GB of a 2 GB machine. A Chrome still there 3 s after SIGTERM is SIGKILLed, with every
// process it started: when it's closed, and when its DevTools connection drops.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeLoopbackPort, launchChrome } from "../../src/browser/chrome.ts";
import { treeOf } from "../../src/turns/process-tree.ts";
import { alive, fakeChrome } from "../support/fake-chrome.ts";
import { until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "chrome-kill-"));
const exe = fakeChrome(dir);
// launchChrome wants a screen on Linux; the fake draws nothing.
const display = process.env.DISPLAY;
process.env.DISPLAY ??= ":99";
const started: number[] = [];
afterAll(() => {
  for (const p of started) if (alive(p)) process.kill(p, "SIGKILL");
  if (display === undefined) delete process.env.DISPLAY;
  rmSync(dir, { recursive: true, force: true });
});

async function launch() {
  const profile = mkdtempSync(join(dir, "profile-"));
  const engine = await launchChrome(profile, {
    exe,
    viewport: { width: 1280, height: 832 },
    port: freeLoopbackPort(),
    // The fake speaks over a port only (Linux's default is the pipe).
    pipe: false,
  });
  const tree = await until("its processes", () => {
    const t = treeOf([engine.pid!]);
    return t.length === 4 && t;
  });
  started.push(...tree);
  return { engine, tree };
}

test("closing a Chrome that ignores SIGTERM ends it and every process it started", async () => {
  const { engine, tree } = await launch();
  await engine.close();
  await until("all of them gone", () => tree.every((p) => !alive(p)), 1_000);
});

test("a Chrome whose connection dropped is ended the same way", async () => {
  const { engine, tree } = await launch();
  engine.cdp.close();
  await until("all of them gone", () => tree.every((p) => !alive(p)), 5_000);
});

test("the fake ignores SIGTERM, as the frozen Chrome did", async () => {
  const { tree } = await launch();
  for (const p of tree) process.kill(p, "SIGTERM");
  await Bun.sleep(500);
  expect(tree.filter(alive)).toEqual(tree);
});
