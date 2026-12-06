// The agent's processes don't inherit KrewBot.app's macOS permissions (security review 2026-12-06): on a Mac, the
// engines and the commands allowed outside the sandbox start through krewbot-disclaim (apps/Mac/Helpers), which makes
// each responsible for itself. Without it, a command the agent ran used KrewBot's Accessibility, Automation and the
// rest, granted for KrewBot's own Mac tools.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * The helper, next to the server binary in KrewBot.app (Contents/Resources/server). Absent: a server run from source
 * or on Linux, which macOS doesn't give KrewBot.app's permissions to in the first place.
 */
export function disclaimHelper(): string | undefined {
  const helper = join(dirname(process.execPath), "krewbot-disclaim");
  return process.platform === "darwin" && existsSync(helper) ? helper : undefined;
}

/** A command line, started through the helper when there is one. */
export function disclaimed(argv: string[], helper = disclaimHelper()): string[] {
  return helper ? [helper, ...argv] : argv;
}
