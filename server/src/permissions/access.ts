// What the assistant may do on the Mac, said once (decisions of 2026-11-15): the words the agent gets when
// something is blocked, the hint after a sandbox block in a command's output, and (access-text.ts) the
// `access` manual page and the prompt's Access section, generated from the rules in code.

import { INSTALL_FOLDERS } from "./sandbox.ts";

/** The card for anything the sandbox blocks: runs one command outside it, or turns full access on. */
export const OUTSIDE_SANDBOX_TOOL = "run_outside_sandbox";
/** "Use this file": copies one file from outside the sandbox into the workspace. */
export const USE_FILE_TOOL = "use_file";

/** What the agent is told when the guard refuses a call, by kind of block. */
export function blockedMessage(v: { reason: string; block?: "forbidden" | "sandbox" }): string {
  if (v.block === "sandbox") return `${v.reason}. Don't give up or tell the user you can't: ${theWayThrough("that file")}`;
  return `${v.reason}. This is on KrewBot's forbidden list: it's always refused, and no card or approval can allow it. Tell the user what you were trying to do and why it's refused, and don't try to work around it.`;
}

/** The next step after any sandbox block, in one sentence. */
function theWayThrough(file: string): string {
  return `to read ${file}, call ${USE_FILE_TOOL} with its path ("Use this file" copies it into your workspace); for anything else, call ${OUTSIDE_SANDBOX_TOOL} with the shell command that does it. The user taps once, on the Mac or the iPhone, and the same card can turn full access on. Wait for their answer.`;
}

const NOT_PERMITTED = "Operation not permitted";
/**
 * What the sandbox's refusal of LaunchServices prints (macOS 15): `open` on a file or URL, `open -a` on an app,
 * and osascript when the app it scripts isn't running (it would have to start it).
 */
const LS_BLOCKED = /LSOpenURLs\w*\(\) failed\b[^\n]*error -54|execution error: File permission error\. \(-54\)/;
/** What osascript prints when the sandbox refuses its Apple Event (macOS 15): "Application isn't running. (-600)". */
const EVENTS_BLOCKED = /execution error: .*\(-600\)/;

/**
 * A sandboxed shell command's output, checked for the sandbox's mark: "Operation not permitted" on a path in
 * the home folder outside the sandbox's folders. Returns one line for the agent with the way through, or
 * undefined. `homes` holds the home folder as written and as resolved; `roots` the folders it may use.
 */
export function sandboxHint(output: string, homes: string[], roots: string[]): string | undefined {
  // `open` (LaunchServices) is closed in the sandbox: what it starts would run outside it.
  if (LS_BLOCKED.test(output))
    return `[KrewBot] The sandbox blocks starting apps (\`open\`, or osascript telling an app that isn't running): an app it starts would run outside the sandbox. Don't give up or tell the user you can't: call ${OUTSIDE_SANDBOX_TOOL} with just the \`open …\` or \`osascript …\` part (run the rest as usual). The user taps once, on the Mac or the iPhone. Wait for their answer.`;
  if (EVENTS_BLOCKED.test(output))
    return `[KrewBot] Your commands don't drive other apps (osascript, Apple Events): KrewBot does. Don't give up or tell the user you can't: call ${OUTSIDE_SANDBOX_TOOL} with just the \`osascript …\` part (run the rest as usual). An app set to Always runs with no card; otherwise the user taps once, on the Mac or the iPhone. Wait for their answer.`;
  if (!output.includes(NOT_PERMITTED)) return undefined;
  for (const line of output.split("\n")) {
    if (!line.includes(NOT_PERMITTED)) continue;
    const install = INSTALL_FOLDERS.find((d) => line.includes(`${d}/`) || line.includes(`${d}:`) || line.includes(`${d}'`));
    if (install)
      return `[KrewBot] The sandbox blocked writing in ${install}: installs go outside the sandbox. Don't give up or tell the user you can't: call ${OUTSIDE_SANDBOX_TOOL} with the install command (e.g. brew install …). The user taps once, on the Mac or the iPhone. Wait for their answer.`;
    for (const home of homes) {
      const at = line.indexOf(home);
      if (at < 0) continue;
      const rest = line.slice(at);
      if (rest.length > home.length && rest[home.length] !== "/" && !`'": `.includes(rest[home.length]!)) continue;
      const ends = [`: ${NOT_PERMITTED}`, "'", '"', "`"].map((e) => rest.indexOf(e)).filter((i) => i > 0);
      const path = (ends.length ? rest.slice(0, Math.min(...ends)) : rest).trim();
      if (roots.some((r) => path === r || path.startsWith(r + "/"))) continue;
      return `[KrewBot] The sandbox blocked ${path}: it's in the home folder, outside your folders. Don't give up or tell the user you can't: ${theWayThrough("one file")}`;
    }
  }
  return undefined;
}
