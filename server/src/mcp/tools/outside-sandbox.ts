import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { basename, extname, isAbsolute, join, normalize, resolve } from "node:path";
import { z } from "zod";
import { lowPriority } from "../../core/low-priority.ts";
import type { Approvals } from "../../approvals/approvals.ts";
import { OUTSIDE_SANDBOX_TOOL, USE_FILE_TOOL } from "../../permissions/access.ts";
import { evaluate, type GuardContext } from "../../permissions/guard.ts";
import { outsideAsk } from "../../permissions/kinds.ts";
import { parseShell } from "../../permissions/shell-parse.ts";
import { expandHome } from "../../permissions/policy.ts";
import { withApproval } from "../approval.ts";
import { copyInside } from "../../core/no-links.ts";
import { defineTool, type ToolResult } from "../endpoint.ts";
import { disclaimed } from "../../runtime/disclaim.ts";

export { OUTSIDE_SANDBOX_TOOL, USE_FILE_TOOL };

/** How long one command may run, and how much of its output the agent gets back (head and tail). */
const LIMIT_MS = 15 * 60_000;
/** Engines give up on a tool call after a minute (OpenCode: 60 s): past this, the output comes as a message. */
const WAIT_MS = 45_000;
const MAX_OUTPUT = 20_000;

export interface OutsideSandboxDeps {
  approvals: Approvals;
  /** The agent is sandboxed right now (a Mac with full access off). */
  sandboxed: () => boolean;
  /** The same rules the guard applies to the agent's own commands: what's refused stays refused. */
  guard: () => GuardContext;
  /** Where the command runs, and where "Use this file" copies a file to (under files/). */
  cwd: string;
  /**
   * Tells the agent in its chat (a hidden system message, so it carries on): the output of a long command, as the
   * person whose turn started it (`asker`, security #15), in a turn of theirs.
   */
  tell: (chatId: string, text: string, asker: string) => void;
  /** Whose the chat's running turn is (ChatStore.askerOf). */
  askerOf: (chatId: string) => string;
  /**
   * The sandbox profile a command crossing the boundary runs under: full access's, which still closes the
   * credential stores and persistence points. Undefined: none (tests, or the sandbox turned off).
   */
  profile?: () => string | undefined;
  /** Runs a command in a login shell, outside the sandbox. Swappable in tests. */
  run?: (command: string, cwd: string, profile?: string) => Promise<{ code: number; output: string; timedOut: boolean }>;
  /** How long the tool call waits before the output goes to a message instead (tests). */
  waitMs?: number;
}

/**
 * The way through the sandbox (decisions of 2026-11-15). Anything the sandbox blocks, a command or a file,
 * gets one card, approved with one tap from any device: run_outside_sandbox runs that one command outside the
 * sandbox ("Allow once") or turns full access on; use_file copies one file into the workspace ("Use this
 * file") or turns full access on. Ordinary approvals stay inside the sandbox: these cards are the only way
 * out. The forbidden list still applies: what's refused stays refused, with no card.
 */
export function outsideSandboxTools(d: OutsideSandboxDeps) {
  const run = d.run ?? runInLoginShell;
  const keyOf = (tool: string, args: unknown) => JSON.stringify({ kind: "krewbot", tool, args });
  /** Not sandboxed (full access) and not approved already: nothing to step outside of. */
  const free = (chatId: string, tool: string, args: unknown) => !d.sandboxed() && !d.approvals.hasApproved(chatId, keyOf(tool, args));
  /**
   * Folders macOS guards with its own permission (security review 2026-12-06): the agent's processes don't have
   * KrewBot's, so even with full access a file there is copied from KrewBot's side.
   */
  const macGuarded = (file: string) =>
    !!d.profile?.() && (file.startsWith("/Volumes/") || MAC_GUARDED.some((rel) => file.startsWith(`${d.guard().policy.home}/${rel}/`)));
  return [
    defineTool({
      name: OUTSIDE_SANDBOX_TOOL,
      title: "Run a command outside the sandbox",
      description:
        "Ask the user to run one shell command outside your sandbox: for anything the sandbox blocked (\"outside your sandbox\", or \"Operation not permitted\" on a path in the home folder), such as installing a tool (brew install …, npm install -g …, an app into /Applications), writing a file in ~/Documents or deleting a folder there, and for driving an app (osascript, which runs on KrewBot's side: an app set to Always runs with no card). With full access, only for what it still blocks: a startup file or git's global config (git config --global), deleting the user's files, or driving an app. The card lets the user allow this command once or turn full access on, with one tap on the Mac or the iPhone. To read a single file, use use_file instead. The forbidden list still applies. When it's approved, call this again with exactly the same arguments: it runs the command and returns its output.",
      input: {
        command: z.string().min(1).max(2000).describe("The exact command, e.g. brew install whisper-cpp"),
        reason: z.string().min(1).max(300).describe("One line for the card: what it does and why"),
      },
      handler: async (ctx, { command, reason }): Promise<ToolResult> => {
        const verdict = evaluate({ kind: "bash", command }, { ...d.guard(), sandboxRoots: undefined });
        if (verdict.tier === "deny")
          return { text: `Refused: ${verdict.reason}. It's on the forbidden list, so no card can allow it.`, isError: true };
        const act = async (): Promise<ToolResult> => {
          const report = (r: Awaited<ReturnType<typeof run>>): ToolResult => {
            const how = r.timedOut ? `stopped after ${LIMIT_MS / 60_000} minutes` : `exit code ${r.code}`;
            return { text: `Ran outside the sandbox: ${command} (${how}):\n${clip(r.output)}`, isError: r.code !== 0 || r.timedOut };
          };
          const asker = d.askerOf(ctx.chatId);
          const running = run(command, d.cwd, d.profile?.());
          const early = await Promise.race([running, Bun.sleep(d.waitMs ?? WAIT_MS).then(() => undefined)]);
          if (early) return report(early);
          void running.then((r) => d.tell(ctx.chatId, `[system] ${report(r).text}`, asker));
          return {
            text: `Started outside the sandbox and still running: ${command}. Its output comes in a message when it finishes (up to ${LIMIT_MS / 60_000} minutes). Tell the user it's running; carry on with what doesn't need it.`,
          };
        };
        // With full access too: the agent asks only for what full access still closes (security review 2026-12-06).
        // Allow once, or turn full access on: a crossing has no Always, except starting an app,
        // which the sandbox closes only so the app doesn't run outside it (kinds.ts, outsideAsk).
        return withApproval(
          d.approvals,
          ctx,
          OUTSIDE_SANDBOX_TOOL,
          { command, reason },
          `Run outside the sandbox: ${command} (${reason})${runsWorkspaceScripts(command, d.cwd) ? `\n${WORKSPACE_SCRIPTS}` : ""}`,
          act,
          outsideAsk(command, d.cwd) ?? { kind: "run-outside" },
        );
      },
    }),
    defineTool({
      name: USE_FILE_TOOL,
      title: "Use a file from outside the sandbox",
      description:
        "Ask the user to let you use one file from outside your sandbox (a PDF in ~/Documents, a video in ~/Downloads): the card says \"Use this file\", and approving copies it into your workspace (files/), with one tap on the Mac or the iPhone; the card can also turn full access on. One file, not a folder; credentials and KrewBot's own files are refused. When it's approved, call this again with the same arguments: it copies the file and gives you the path to read.",
      input: {
        path: z.string().min(1).max(1000).describe("The file's full path, e.g. ~/Documents/report.pdf"),
        reason: z.string().min(1).max(300).describe("One line for the card: what you'll do with it"),
      },
      handler: async (ctx, { path, reason }): Promise<ToolResult> => {
        const g = d.guard();
        const expanded = expandHome(path, g.policy.home);
        const given = normalize(isAbsolute(expanded) ? expanded : resolve(d.cwd, expanded));
        // The file itself, with every link resolved: what's checked, shown and copied (a link in the workspace
        // never reaches a file the forbidden list refuses).
        let file: string;
        try {
          file = realpathSync(given);
        } catch {
          return { text: `There's no file at ${given}.`, isError: true };
        }
        for (const p of new Set([given, file])) {
          const verdict = evaluate({ kind: "read", path: p }, { ...g, sandboxRoots: undefined });
          if (verdict.tier === "deny")
            return { text: `Refused: ${verdict.reason}. It's on the forbidden list, so no card can allow it.`, isError: true };
        }
        const stat = statSync(file);
        if (!stat.isFile())
          return {
            text: `${file} is a folder: use_file takes one file. For a folder, use run_outside_sandbox (e.g. to copy it into your workspace).`,
            isError: true,
          };
        const act = async (): Promise<ToolResult> => {
          const data = readSame(file, stat);
          if (!data) return { text: `${file} changed since it was approved: ask again.`, isError: true };
          const copy = copyInto(d.cwd, data, basename(file));
          if (!copy) return { text: "Your workspace's files folder isn't a plain folder: the file wasn't copied.", isError: true };
          return { text: `Copied ${file} into your workspace: ${copy}. Read it there.` };
        };
        if (free(ctx.chatId, USE_FILE_TOOL, { path, reason }))
          return macGuarded(file) ? act() : { text: `You have full access: read ${file} where it is.` };
        // The approval is for this very file: another one put at the same path before the copy isn't.
        return withApproval(
          d.approvals,
          ctx,
          USE_FILE_TOOL,
          { path, reason, file, id: identity(stat) },
          `Use this file: ${file} (${reason})`,
          act,
          {
            kind: "use-files",
          },
        );
      },
    }),
  ];
}

/** A file's identity: another file put at its path has another. */
function identity(s: Stats): string {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
}

/** The file's bytes, when it's still the approved one (no link in the way); else undefined. */
function readSame(file: string, approved: Stats): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const now = fstatSync(fd);
    return now.isFile() && identity(now) === identity(approved) ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** On the card when the command would run code the assistant wrote in its workspace (security review 2026-12-06). */
/** The home folder's folders macOS asks a program's own permission for (Files and Folders, iCloud Drive). */
const MAC_GUARDED = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage"];

export const WORKSPACE_SCRIPTS = "Runs scripts from your assistant's workspace";

/** Project tools and the files whose scripts they run from the folder they start in. */
const PROJECT_FILES: Array<[RegExp, string[]]> = [
  [/^(npm|pnpm|yarn|bun|npx|bunx)\b/, ["package.json"]],
  [/^(make|gmake)\b/, ["Makefile", "makefile", "GNUmakefile"]],
  [/^(pip3?|python3? -m pip|uv pip) install\b.*(\s\.(\s|$|\[)|\s-e\s)/, ["setup.py", "pyproject.toml", "setup.cfg"]],
  [/^python3? setup\.py\b/, ["setup.py"]],
  [
    /^(cargo|swift|go|gradle|\.\/gradlew|mvn|rake|bundle|composer|just|task)\b/,
    [
      "Cargo.toml",
      "Package.swift",
      "go.mod",
      "build.gradle",
      "build.gradle.kts",
      "gradlew",
      "pom.xml",
      "Rakefile",
      "Gemfile",
      "composer.json",
      "justfile",
      "Taskfile.yml",
    ],
  ],
];

/**
 * Whether a command run outside the sandbox would run scripts from the assistant's workspace: a project tool there
 * (npm install runs package.json's scripts, make the Makefile…) or a script file in it (./build.sh, sh x.sh).
 * A command that `cd`s somewhere first is checked in that folder.
 */
export function runsWorkspaceScripts(command: string, workspace: string): boolean {
  const inside = (p: string) => p === workspace || p.startsWith(workspace + "/");
  let dir = workspace;
  for (const c of parseShell(command).commands) {
    const words = c.split(" ");
    if (words[0] === "cd") {
      dir = resolve(dir, words.slice(1).join(" ") || "~");
      continue;
    }
    if (!inside(dir)) continue;
    for (const [tool, files] of PROJECT_FILES) if (tool.test(c) && files.some((f) => existsSync(join(dir, f)))) return true;
    // A script file: ./build.sh, sh build.sh, python setup.py, node x.js, or a path into the workspace.
    const runner = /^((ba|z|da)?sh|python3?|node|ruby|perl|bun|deno)$/.test(words[0]!);
    const script = runner ? words.slice(1).find((w) => !w.startsWith("-")) : words[0];
    if (!script) continue;
    const path = resolve(dir, script);
    if ((runner || script.includes("/")) && inside(path) && existsSync(path)) return true;
  }
  return false;
}

/**
 * Writes a file into the workspace's files/ under its own name, or "name (2)" and so on when that's taken. Never
 * through a link: a files/ that's a link (or anything but a folder) gets nothing, and undefined is returned.
 */
function copyInto(workspace: string, data: Buffer, name: string): string | undefined {
  const dir = join(workspace, "files");
  const there = lstatSync(dir, { throwIfNoEntry: false });
  if (!there) mkdirSync(dir);
  else if (!there.isDirectory()) return undefined;
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let i = 1; ; i++) {
    const file = i === 1 ? name : `${stem} (${i})${ext}`;
    try {
      if (copyInside(workspace, `files/${file}`, data)) return join(dir, file);
    } catch {
      return undefined;
    }
  }
}

function clip(s: string): string {
  if (s.length <= MAX_OUTPUT) return s || "(no output)";
  const half = MAX_OUTPUT / 2;
  return `${s.slice(0, half)}\n… (${s.length - MAX_OUTPUT} characters cut) …\n${s.slice(-half)}`;
}

async function runInLoginShell(command: string, cwd: string, profile?: string) {
  // A login shell, so Homebrew and the user's PATH are there, as in their own Terminal (zsh on a Mac).
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
  // Outside the sandbox, but not with KrewBot.app's macOS permissions: those are for KrewBot's own Mac tools.
  const argv = disclaimed(profile ? ["/usr/bin/sandbox-exec", "-p", profile, shell, "-lc", command] : [shell, "-lc", command]);
  const p = Bun.spawn(lowPriority(argv), { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill();
  }, LIMIT_MS);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { code, output: [out, err].filter(Boolean).join("\n"), timedOut };
}
