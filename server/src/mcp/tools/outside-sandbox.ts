import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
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
import { logger } from "../../core/log.ts";
import { defineTool, type ToolResult } from "../endpoint.ts";
import { disclaimed } from "../../runtime/disclaim.ts";

export { OUTSIDE_SANDBOX_TOOL, USE_FILE_TOOL };

const log = logger("outside-sandbox");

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
  /** The assistant's workspace: where "Use this file" copies a file to (under files/). */
  cwd: string;
  /**
   * Where approved commands run: each in an empty folder of its own in here, with its own temp folder. The agent
   * can't write here (so it can't plant anything a command would pick up); no spaces in the path.
   */
  runDir: string;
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
  /** Runs a command in a login shell, outside the sandbox, with `env` added. Swappable in tests. */
  run?: (
    command: string,
    cwd: string,
    profile?: string,
    env?: Record<string, string>,
  ) => Promise<{ code: number; output: string; timedOut: boolean }>;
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
      description: `Ask the user to run one shell command outside your sandbox: for anything the sandbox blocked ("outside your sandbox", or "Operation not permitted" on a path in the home folder), such as installing a tool (brew install …, npm install -g …, an app into /Applications), writing a file in ~/Documents or deleting a folder there, and for driving an app (osascript, which runs on KrewBot's side: an app set to Always runs with no card). With full access, only for what it still blocks: a startup file or git's global config (git config --global), deleting the user's files, or driving an app. It runs in an empty folder of its own, not your workspace: relative paths don't reach your workspace's files, so give full paths (${d.cwd}/…) or start with cd ${d.cwd} && …. The card lets the user allow this command once or turn full access on, with one tap on the Mac or the iPhone. To read a single file, use use_file instead. The forbidden list still applies. When it's approved, call this again with exactly the same arguments: it runs the command and returns its output.`,
      input: {
        command: z.string().min(1).max(2000).describe("The exact command, e.g. brew install whisper-cpp"),
        reason: z.string().min(1).max(300).describe("One line for the card: what it does and why"),
      },
      handler: async (ctx, { command, reason }): Promise<ToolResult> => {
        // Its own folder, one for each call (a run of the same command never empties another's still running): the
        // same for this call's card, forbidden-list check and run (relative paths resolve alike).
        const own = join(
          d.runDir,
          `${createHash("sha256").update(`${ctx.chatId}\n${command}`).digest("hex").slice(0, 16)}-${randomUUID().slice(0, 8)}`,
        );
        const dir = join(own, "work");
        const guard = d.guard();
        const verdict = evaluate({ kind: "bash", command }, { ...guard, cwd: dir, sandboxRoots: undefined });
        if (verdict.tier === "deny")
          return { text: `Refused: ${verdict.reason}. It's on the forbidden list, so no card can allow it.`, isError: true };
        const act = async (): Promise<ToolResult> => {
          const report = (r: Awaited<ReturnType<typeof run>>): ToolResult => {
            const how = r.timedOut ? `stopped after ${LIMIT_MS / 60_000} minutes` : `exit code ${r.code}`;
            return { text: `Ran outside the sandbox: ${command} (${how}):\n${clip(r.output)}`, isError: r.code !== 0 || r.timedOut };
          };
          const asker = d.askerOf(ctx.chatId);
          const tmp = join(own, "tmp");
          for (const f of [dir, tmp]) mkdirSync(f, { recursive: true, mode: 0o700 });
          const running = run(command, dir, d.profile?.(), {
            TMPDIR: tmp,
            HOMEBREW_TEMP: tmp,
            // git finds no repo above its folder, nor the workspace's own above a folder in it.
            GIT_CEILING_DIRECTORIES: `${own}:${d.cwd}`,
          }).finally(() => rmSync(own, { recursive: true, force: true }));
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
          `Run outside the sandbox: ${command} (${reason})${runsWorkspaceScripts(command, d.cwd, guard.policy.home, dir) ? `\n${WORKSPACE_SCRIPTS}` : ""}`,
          act,
          outsideAsk(command, dir) ?? { kind: "run-outside" },
        );
      },
    }),
    defineTool({
      name: USE_FILE_TOOL,
      title: "Use a file from outside the sandbox",
      description:
        "Ask the user to let you use one file from outside your sandbox (a PDF in ~/Documents, a video in ~/Downloads): the card says \"Use this file\", and approving copies it into your workspace (files/), with one tap on the Mac or the iPhone; the card can also turn full access on. One file, not a folder; credentials and KrewBot's own files are refused. A file of the user's in ~/Documents, ~/Desktop or ~/Downloads usually comes at once, without a card. When it's approved, call this again with the same arguments: it copies the file and gives you the path to read.",
      input: {
        path: z.string().min(1).max(1000).describe("The file's full path, e.g. ~/Documents/report.pdf"),
        reason: z.string().min(1).max(300).describe("One line for the card: what you'll do with it"),
        just_read: z
          .boolean()
          .optional()
          .describe("true when you only look at it now: the copy is deleted when your answer is finished (a worker needs its own)"),
      },
      handler: async (ctx, { path, reason, just_read }): Promise<ToolResult> => {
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
          const copy = copyInto(d.cwd, data, basename(file), just_read ? readFolder(ctx.chatId) : "files");
          if (!copy) return { text: "Your workspace's files folder isn't a plain folder: the file wasn't copied.", isError: true };
          return {
            text: `Copied ${file} into your workspace: ${copy}. Read it there.${just_read ? " It's deleted when this answer is finished." : ""}`,
          };
        };
        // The owner's own files in their own folders: read without a card while that's on (Settings → Privacy & Security).
        const home = g.policy.home;
        const folder = READ_FREELY.find((f) => [given, file].every((p) => p.startsWith(`${home}/${f}/`)));
        if (
          folder &&
          d.askerOf(ctx.chatId) === "" &&
          d.approvals.isAlways([{ kind: "read-files", scope: `~/${folder}` }]) &&
          [given, file].every((p) => evaluate({ kind: "read", path: p }, { ...g, sandboxRoots: undefined }).tier === "allow") &&
          ![given, file].some(secretByName) &&
          !secretInside(file, stat)
        )
          return act();
        if (free(ctx.chatId, USE_FILE_TOOL, { path, reason }))
          return macGuarded(file) ? act() : { text: `You have full access: read ${file} where it is.` };
        // The approval is for this very file: another one put at the same path before the copy isn't.
        return withApproval(
          d.approvals,
          ctx,
          USE_FILE_TOOL,
          { path, reason, file, id: identity(stat), ...(just_read ? { just_read } : {}) },
          `Use this file: ${file} (${reason})${just_read ? "; the copy is deleted afterwards" : ""}`,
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

/** The person's own folders their files may be read from without a card (kind read-files). */
export const READ_FREELY = ["Documents", "Desktop", "Downloads"];

/**
 * A key, a credential or a browser's saved data by its name or place, wherever it sits: read freely from the person's
 * folders, it keeps its card (the forbidden list only knows the usual places in the home folder).
 */
const SECRET_PLACES = /\/\.(?:ssh|aws|gnupg|kube|docker|azure|config\/gcloud|password-store)\//i;
const SECRET_NAMES =
  /(?:^|\/)(?:id_[a-z0-9_-]+(?:\.pub)?|\.env(?:rc|\..*)?|[^/]*\.env|[^/]*\.(?:pem|p8|p12|pfx|key|keystore|jks|kdbx|keychain(?:-db)?|ovpn|gpg|asc|ppk)|(?:Cookies|Login Data|Web Data|Local State|Secure Preferences|key[34]\.db|logins\.json|cert9\.db)(?:-journal)?|[^/]*(?:credential|secret|service[-_]?account|token|password)[^/]*)$/i;
export const secretByName = (path: string) => SECRET_PLACES.test(path) || SECRET_NAMES.test(path);

/** A private key, a cloud key or a service account's credentials in the file's first 64 KB. */
const SECRET_TEXT =
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|"private_key"\s*:|\bAKIA[0-9A-Z]{16}\b|\bsk-(?:ant-|live_|proj-)[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abpr]-[A-Za-z0-9-]{10,}/;
function secretInside(file: string, stat: Stats): boolean {
  const data = readSame(file, stat);
  if (!data) return true; // changed or unreadable: the card decides
  return SECRET_TEXT.test(data.subarray(0, 65_536).toString("latin1"));
}

/** The home folder's folders macOS asks a program's own permission for (Files and Folders, iCloud Drive). */
const MAC_GUARDED = ["Desktop", "Documents", "Downloads", "Library/Mobile Documents", "Library/CloudStorage"];

/** On the card when the command would run code the assistant wrote in its workspace (security review 2026-12-06). */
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
 * (npm install runs package.json's scripts, make the Makefile…), git in it (a repo's config runs hooks and
 * fsmonitor), or a script file in it (./build.sh, sh x.sh). It starts in `from`; a command that `cd`s (or
 * `pushd`es) somewhere is checked in that folder, and one given a folder (`-C`, `--prefix`) in that one. Judged by
 * path, `~` and $HOME expanded.
 */
export function runsWorkspaceScripts(command: string, workspace: string, home = "", from = workspace): boolean {
  const inside = (p: string) => p === workspace || p.startsWith(workspace + "/");
  const at = (base: string, p: string) => resolve(base, home ? expandHome(p, home) : p);
  let dir = from;
  for (const c of parseShell(command).commands) {
    const words = c.split(" ");
    if (words[0] === "cd" || words[0] === "pushd") {
      dir = at(dir, words.slice(1).join(" ") || "~");
      continue;
    }
    let here = dir;
    for (let i = 1; i < words.length; i++) {
      const given = words[i] === "-C" || words[i] === "--prefix" ? words[i + 1] : /^--prefix=(.+)$/.exec(words[i]!)?.[1];
      if (given) here = at(dir, given);
    }
    if (!inside(here)) {
      // A script named by its path into the workspace, from anywhere.
      const script = words
        .slice(/^((ba|z|da)?sh|python3?|node|ruby|perl|bun|deno)$/.test(words[0]!) ? 1 : 0)
        .find((w) => !w.startsWith("-"));
      if (script?.includes("/") && inside(at(here, script)) && existsSync(at(here, script))) return true;
      continue;
    }
    if (words[0] === "git") return true;
    for (const [tool, files] of PROJECT_FILES) if (tool.test(c) && files.some((f) => existsSync(join(here, f)))) return true;
    // A script file: ./build.sh, sh build.sh, python setup.py, node x.js, or a path into the workspace.
    const runner = /^((ba|z|da)?sh|python3?|node|ruby|perl|bun|deno)$/.test(words[0]!);
    const script = runner ? words.slice(1).find((w) => !w.startsWith("-")) : words[0];
    if (!script) continue;
    const path = at(here, script);
    if ((runner || script.includes("/")) && inside(path) && existsSync(path)) return true;
  }
  return false;
}

/** Where copies made only to be read go: a folder for each chat, deleted when its turn is over. Hidden: the Library doesn't list it. */
const JUST_READ = "files/.just-read";
const readFolder = (chatId: string) => `${JUST_READ}/${createHash("sha256").update(chatId).digest("hex").slice(0, 16)}`;

/** Whether `rel` in the workspace is a plain folder all the way down (no link the agent put in its place). */
function plainFolder(workspace: string, rel: string): boolean {
  const parts = rel.split("/");
  return parts.every((_, i) => lstatSync(join(workspace, ...parts.slice(0, i + 1)), { throwIfNoEntry: false })?.isDirectory());
}

/** Deletes the copies a chat's turn made only to read; without a chat, everyone's (at the server's start). */
export function dropReadCopies(workspace: string, chatId?: string): void {
  const rel = chatId === undefined ? JUST_READ : readFolder(chatId);
  try {
    if (plainFolder(workspace, rel)) rmSync(join(workspace, rel), { recursive: true, force: true });
  } catch (err) {
    log.warn("couldn't delete the copies made to read", { error: String(err) });
  }
}

/**
 * Writes a file into a folder of the workspace (files/, usually) under its own name, or "name (2)" and so on when
 * that's taken. Never through a link: a folder that's a link (or anything else) gets nothing, and undefined is returned.
 */
function copyInto(workspace: string, data: Buffer, name: string, folder: string): string | undefined {
  const dir = join(workspace, folder);
  const parts = folder.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join("/");
    if (!lstatSync(join(workspace, rel), { throwIfNoEntry: false })) mkdirSync(join(workspace, rel));
    if (!plainFolder(workspace, rel)) return undefined;
  }
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let i = 1; ; i++) {
    const file = i === 1 ? name : `${stem} (${i})${ext}`;
    try {
      if (copyInside(workspace, `${folder}/${file}`, data)) return join(dir, file);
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

/**
 * Run after the login profile (which sets the PATH: path_helper, the user's own files): only absolute PATH entries,
 * `~/…` expanded. An empty or relative one (`.`, `node_modules/.bin`) would find programs in the folder it runs in.
 */
const ABSOLUTE_PATH = `p="$(printf '%s' "$PATH" | /usr/bin/awk -v h="$HOME" 'BEGIN { RS = ":" } { if (substr($0, 1, 2) == "~/") $0 = h substr($0, 2) } substr($0, 1, 1) == "/" { printf "%s%s", s, $0; s = ":" }')"; [ -n "$p" ] && PATH="$p"; unset p; export PATH`;

async function runInLoginShell(command: string, cwd: string, profile?: string, env: Record<string, string> = {}) {
  // A login shell, so Homebrew and the user's PATH are there, as in their own Terminal (zsh on a Mac).
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
  const script = `${ABSOLUTE_PATH}\n${command}`;
  // Outside the sandbox, but not with KrewBot.app's macOS permissions: those are for KrewBot's own Mac tools.
  const argv = disclaimed(profile ? ["/usr/bin/sandbox-exec", "-p", profile, shell, "-lc", script] : [shell, "-lc", script]);
  const p = Bun.spawn(lowPriority(argv), { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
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
