// No test may open anything on the developer's Mac (loaded before every test file, bunfig.toml). macOS `open`
// starts apps and opens URLs in the user's own browser: the server uses it for a sign-in page, to start the user's
// Chrome, to start KrewBot's own Chrome or Chromium, and for System Settings. A test that reached one of those
// opened windows on the developer's screen. Here every `open` a test process or the engines it runs would start is
// refused, with the stack of who asked, unless the run opts in (KREWBOT_TEST_ALLOW_OPEN=1) or a test does
// (allowOpen). Elsewhere (Linux CI, containers) there's no `open`, and nothing changes.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

type Guard = { allowed: boolean; refused: string[] };
type SpawnArgs = [unknown, ...unknown[]];

// Kept on Bun itself: with --parallel each file gets a fresh global and runs this module again, but Bun.spawn is
// wrapped once per process, so the state the wrapper reads must be the one allowOpen sets.
const KEY = Symbol.for("krewbot.noOpen");
const bun = Bun as unknown as Record<string | symbol, unknown>;
const state = (): Guard => (bun[KEY] ??= { allowed: process.env.KREWBOT_TEST_ALLOW_OPEN === "1", refused: [] }) as Guard;

/** Every `open` refused in this process, as its command line. */
export const refusedOpens = (): readonly string[] => state().refused;

/** Lets `open` run (or stops it again) in this test process; the engines' own `open` stays refused. */
export function allowOpen(on: boolean): void {
  state().allowed = on;
}

/** Whether a command line runs macOS `open`. */
export function isOpen(cmd: readonly string[] | undefined): boolean {
  return !!cmd?.length && basename(String(cmd[0])) === "open";
}

function commandOf(args: SpawnArgs): string[] | undefined {
  const first = args[0];
  if (Array.isArray(first)) return first.map(String);
  if (first && typeof first === "object" && Array.isArray((first as { cmd?: unknown }).cmd))
    return (first as { cmd: unknown[] }).cmd.map(String);
  return undefined;
}

/** Refuses `open` from now on, on a Mac. */
export function guardOpen(platform = process.platform): void {
  if (platform !== "darwin") return;
  const s = state();
  if (!bun[Symbol.for("krewbot.noOpen.wrapped")]) {
    bun[Symbol.for("krewbot.noOpen.wrapped")] = true;
    for (const name of ["spawn", "spawnSync"] as const) {
      const real = Bun[name] as (...a: SpawnArgs) => unknown;
      bun[name] = (...args: SpawnArgs) => {
        const cmd = commandOf(args);
        if (cmd && isOpen(cmd) && !state().allowed) {
          const line = cmd.join(" ");
          s.refused.push(line);
          const err = new Error(`A test ran \`${line}\`: tests never open apps or pages on a Mac (test/support/no-open.ts)`);
          console.error(err.stack);
          throw err;
        }
        // Bun's default child environment is the one the process started with: give it today's PATH (the shim's).
        if (Array.isArray(args[0])) {
          const o = (args[1] ?? {}) as { env?: unknown };
          if (!o.env) return real(args[0], { ...o, env: process.env }, ...args.slice(2));
        } else if (args[0] && typeof args[0] === "object" && !(args[0] as { env?: unknown }).env) {
          return real({ ...(args[0] as object), env: process.env }, ...args.slice(1));
        }
        return real(...args);
      };
    }
  }
  // The engines (Claude Code, OpenCode) and scripts find `open` on the PATH they inherit: a stand-in that refuses.
  if (process.env.KREWBOT_TEST_ALLOW_OPEN === "1") return;
  const dir = join(tmpdir(), "krewbot-no-open");
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, "open");
  writeFileSync(
    shim,
    `#!/bin/sh\necho "refused: open $* (tests never open apps or pages on a Mac, test/support/no-open.ts)" >&2\nexit 1\n`,
  );
  chmodSync(shim, 0o755);
  if (!process.env.PATH?.split(delimiter).includes(dir)) process.env.PATH = `${dir}${delimiter}${process.env.PATH ?? ""}`;
}
