// Security audit 2026-12-03 (#10): in the container the agent user could reach KrewBot's browser three ways besides
// its DevTools port (now a pipe, chrome-start.test.ts): open file:///data/secret.key in it (it runs as the server
// user), and watch or drive its window through the virtual screen, which took any local client.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DOCKERFILE = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8");

test("the browser's policy blocks file:// wherever Chrome for Testing, Chromium and Chrome look", () => {
  const loop = DOCKERFILE.match(
    /for d in ([^;]+); do \\\n\s{2,}mkdir -p "\$d\/policies\/managed" && printf '(.+)\\n' > "\$d\/policies\/managed\/krewbot.json"/,
  );
  expect(loop).not.toBeNull();
  expect(loop![1]!.split(" ").sort()).toEqual(["/etc/chromium", "/etc/opt/chrome", "/etc/opt/chrome_for_testing"]);
  expect(JSON.parse(loop![2]!)).toEqual({ URLBlocklist: ["file://*"] });
});

test("Xvfb takes only the server user's cookie, from a 0600 Xauthority", () => {
  expect(DOCKERFILE).toMatch(/install -y --no-install-recommends [^\n]*\bxauth\b/);
  expect(DOCKERFILE).toContain(`(umask 077 && xauth -q -f "$XAUTHORITY" add :99 . `);
  expect(DOCKERFILE).toMatch(/' {2}Xvfb :99 -auth "\$XAUTHORITY" /);
  expect(DOCKERFILE).not.toMatch(/Xvfb :99 -screen/);
});
