import { isAbsolute, normalize, resolve } from "node:path";
import { expandHome, forbiddenGroup, matchRule, strictest, type CompiledPolicy, type Tier } from "./policy.ts";
import { commandScope, deleteAsk, folderOf, KINDS, type KindId } from "./kinds.ts";
import { parseShell, type ParsedCommand } from "./shell-parse.ts";
import { carriesData, fetchedUrls, literalReads, sendsData } from "./uploads.ts";

/**
 * An engine-neutral tool call. Engine adapters translate their native tool calls into this shape
 * before asking the guard (design §9: one policy, guard logic in our server, thin adapters).
 */
export type NeutralCall =
  | { kind: "bash"; command: string }
  /** `pattern`: the file names it lists, under `path`. */
  | { kind: "read"; path: string; pattern?: string }
  | { kind: "edit"; path: string }
  | { kind: "fetch"; url: string }
  | { kind: "search"; query: string } // the engine's own web search (Claude Code's WebSearch)
  | { kind: "krewbot"; tool: string } // our own MCP tools, by bare name; they enforce argument rules themselves (layer A)
  | { kind: "safe" } // engine-internal tools with no side effects (todo lists, tool search)
  | { kind: "worker"; title: string; brief: string } // starts a worker; each of its calls is checked as usual
  | { kind: "external"; tool: string }; // anything else (third-party MCP tools…): ask

export interface Verdict {
  tier: Tier;
  /** Why, in words the agent and user can read. */
  reason: string;
  /** The exact action, as shown on an approval card. */
  action: string;
  /**
   * For a deny, what kind of block it is (decisions of 2026-11-15): on the forbidden list (refused always,
   * no card; `forbidden` names its group), or outside the sandbox (the card is the way through).
   */
  block?: "forbidden" | "sandbox";
  forbidden?: string;
  /** For an ask: its kind and scope (kinds.ts), for the card's "Always allow" and the user's Always choices. */
  kind?: KindId;
  scope?: string;
  /** A command line's asks, one per kind and scope (when it has more than one, `kind` is unset). */
  asks?: Array<{ kind: KindId; scope: string }>;
  /** A command line that asks only because part of it can't be read: every command in it would be allowed. */
  unreadableOnly?: boolean;
}

export interface GuardContext {
  policy: CompiledPolicy;
  cwd: string;
  /** When set (the sandboxed default), file tools may only touch these folders. */
  sandboxRoots?: string[];
  /**
   * Folders the agent may read but never edit, even when sandboxed: Claude Code's own skills, and the folders
   * the user chose "Always allow" for on a "Use this file" card.
   */
  readOnlyRoots?: string[];
  /**
   * On a Mac, where the agent's processes don't have KrewBot.app's macOS permissions (security review 2026-12-06):
   * driving an app goes through run_outside_sandbox, which runs on KrewBot's side and honours the same Always.
   */
  appsViaServer?: boolean;
  /** Full access on a Mac: files its tools still don't edit (startup files, git's config); the card does. */
  fullAccessClosed?: string[];
}

export function evaluate(call: NeutralCall, ctx: GuardContext): Verdict {
  switch (call.kind) {
    case "bash":
      return evaluateBash(call.command, ctx);
    case "read":
    case "edit": {
      const path = absolutePath(call.path, ctx);
      const verb = call.kind === "read" ? "Read" : "Edit";
      const within = (roots: string[]) => roots.some((r) => path === r || path.startsWith(r + "/"));
      const rule = matchRule(call.kind === "read" ? ctx.policy.read : ctx.policy.edit, path);
      // The forbidden list first: a credential outside the sandbox (or in a folder set to Always) is forbidden.
      if (rule.forbidden) return forbidden(rule.forbidden, `${verb.toLowerCase()} ${path}`, `${verb} ${path}`);
      if (call.kind === "read" && ctx.readOnlyRoots && within(ctx.readOnlyRoots)) {
        return { tier: rule.tier, reason: reasonFor(rule.tier, `read ${path}`), action: `Read ${path}` };
      }
      if (ctx.sandboxRoots && !within(ctx.sandboxRoots)) {
        return { tier: "deny", block: "sandbox", reason: `${path} is outside your sandbox`, action: `${verb} ${path}` };
      }
      if (call.kind === "edit" && ctx.fullAccessClosed && within(ctx.fullAccessClosed))
        return {
          tier: "deny",
          block: "sandbox",
          reason: `${path} stays closed to your tools even with full access`,
          action: `${verb} ${path}`,
        };
      const v: Verdict = { tier: rule.tier, reason: reasonFor(rule.tier, `${verb.toLowerCase()} ${path}`), action: `${verb} ${path}` };
      if (rule.tier === "ask" && rule.kind) Object.assign(v, { kind: rule.kind, scope: scopeOfPath(rule.kind, path, ctx.policy.home) });
      return v;
    }
    case "fetch":
      return { tier: "allow", reason: "Web reads are allowed", action: `Fetch ${call.url}` };
    case "search":
      return { tier: "allow", reason: "Web search is allowed", action: `Search the web for ${call.query}` };
    case "krewbot":
    case "safe":
    case "worker":
      return { tier: "allow", reason: "Allowed", action: "" };
    case "external":
      return {
        tier: "ask",
        reason: "Tools from other services ask first",
        action: `Use ${call.tool}`,
        kind: "other-tool",
        scope: call.tool,
      };
  }
}

function evaluateBash(command: string, ctx: GuardContext): Verdict {
  const parsed = parseShell(command);
  let tier: Tier = "allow";
  let worst = "";
  let group: string | undefined;
  // Each simple command that asks, by kind and scope: "Always allow" covers the line only if it covers all.
  const asks = new Map<string, { kind: KindId; scope: string }>();
  for (const cmd of parsed.commands) {
    // Expand ~ and $HOME in the command too, so `rm -rf ~` and `rm -rf $HOME` match the same rules.
    const expanded = expandHome(cmd, ctx.policy.home);
    // The whole command, and its subcommand alone (security audit #40): an allow must hold for both, so `gh auth token
    // > view` isn't a read and `git -C . push` is a push. curl and wget sending data ask (#35).
    // And as the program's own name with its options in the rules' order (`/usr/bin/ssh` is ssh, `rm -fr` is `rm -rf`):
    // a disguised form is held to the same rules.
    const plain = plainForm(expanded);
    let rule = [expanded, subcommandForm(expanded), plain, subcommandForm(plain)]
      .map((form) => matchRule(ctx.policy.bash, form))
      .reduce((a, b) => (strictest(a.tier, b.tier) === b.tier && b.tier !== a.tier ? b : a));
    if (rule.tier === "allow" && sendsData(expanded)) rule = { tier: "ask", kind: "upload" };
    // Full access doesn't delete in the user's own folders, nor wipe one (security review 2026-12-06): the card does.
    if (ctx.fullAccessClosed && deleteAsk(plain.split(" "), ctx.cwd, ctx.policy.home))
      return { tier: "deny", block: "sandbox", reason: "Deleting the user's own files goes through run_outside_sandbox", action: command };
    // Full access doesn't edit git's global config (security review 2026-12-06): its card does.
    if (ctx.fullAccessClosed && /^git config\b.*\s--global\b/.test(subcommandForm(plain)))
      return {
        tier: "deny",
        block: "sandbox",
        reason: "git's global config stays closed to your tools even with full access",
        action: command,
      };
    if (strictest(tier, rule.tier) !== tier || (rule.tier === tier && !worst)) {
      worst = cmd;
      if (rule.forbidden) group = rule.forbidden;
    }
    tier = strictest(tier, rule.tier);
    if (rule.tier === "ask" && rule.kind) {
      const scope = commandScope(rule.kind, cmd, ctx.policy.home);
      asks.set(`${rule.kind} ${scope}`, { kind: rule.kind, scope });
    }
  }
  if (tier === "deny") return forbidden(group ?? "admin", worst || command, command);
  // The agent's processes send no Apple Events (security audit 2026-12-03, #9; review 2026-12-06): an app is driven from
  // KrewBot's side, with its permissions and the same Always.
  const app = ctx.appsViaServer ? [...asks.values()].find((a) => a.kind === "control-apps") : undefined;
  if (app)
    return {
      tier: "deny",
      block: "sandbox",
      reason: `Driving ${app.scope || "another app"} goes through run_outside_sandbox`,
      action: command,
    };
  let unreadableOnly = false;
  if (parsed.opaque.length) {
    if (tier === "allow") worst = `contains ${parsed.opaque.join(", ")}`;
    // Only sourced files, each named literally: an Always per file. Anything else unreadable: Ask-only.
    const files = sourcedFiles(command, parsed, ctx);
    unreadableOnly = tier === "allow" && !files;
    tier = "ask";
    if (files) for (const f of files) asks.set(`source-file ${f}`, { kind: "source-file", scope: f });
    else asks.set("shell-code ", { kind: "shell-code", scope: "" });
  }
  const v: Verdict = { tier, reason: reasonFor(tier, worst || command), action: command };
  if (unreadableOnly) v.unreadableOnly = true;
  if (tier === "ask" && asks.size) v.asks = [...asks.values()];
  if (asks.size === 1) Object.assign(v, [...asks.values()][0]);
  return v;
}

/**
 * A command by its program's name, not its path, and rm's recursive option spelt as the rules spell it (`-fr`, `-R`,
 * `--recursive` are `-r…`).
 */
export function plainForm(command: string): string {
  const words = command.split(" ");
  words[0] = words[0]!.split("/").pop()!;
  if (words[0] === "rm")
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === "--recursive") words[i] = "-r";
      else if (/^-[A-Za-z]*[rR][A-Za-z]*$/.test(w)) words[i] = `-r${w.slice(1).replace(/[rR]/g, "")}`;
    }
  return words.join(" ");
}

/** Options git takes before its subcommand, with a value as the next word. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);

/**
 * A command as its subcommand reads: git without its global options (`git -C x -c a=b push` is `git push`), gh with its
 * command and subcommand only (`gh pr list`, never what follows: an argument or a redirect named `view`).
 */
export function subcommandForm(command: string): string {
  const words = command.split(" ");
  const program = words[0]?.split("/").pop();
  if (program === "gh") return ["gh", ...words.slice(1, 3)].join(" ");
  if (program !== "git") return command;
  let i = 1;
  while (i < words.length && words[i]!.startsWith("-")) i += GIT_VALUE_OPTIONS.has(words[i]!) ? 2 : 1;
  return ["git", ...words.slice(i)].join(" ");
}

/** The scope of a file read or edit that asks: the folder it's in. */
function scopeOfPath(kind: KindId, path: string, home: string): string {
  return KINDS[kind].scope === "folder" ? folderOf(path, home) : "";
}

function forbidden(group: string, what: string, action: string): Verdict {
  return { tier: "deny", block: "forbidden", forbidden: group, reason: `Not allowed: ${what} (${forbiddenGroup(group).why})`, action };
}

function reasonFor(tier: Tier, what: string): string {
  if (tier === "deny") return `Not allowed: ${what}`;
  if (tier === "ask") return `Needs the user's approval: ${what}`;
  return "Allowed";
}

/**
 * The files a line sources, written as Always remembers them (full path, ~ for the home folder), when sourcing them is
 * the line's only unreadable code and each is named literally; else undefined. A relative name on a line that changes
 * folder (`cd x; . ./env`) can't be told for sure: no Always.
 */
/** Builtins that change the shell's variables, options or commands: a line with one gets no Always for a sourced file. */
const SHELL_STATE = new Set(
  "printf read declare typeset export local readonly mapfile readarray eval set unset shopt alias enable builtin command hash let trap".split(
    " ",
  ),
);

function sourcedFiles(command: string, parsed: ParsedCommand, ctx: GuardContext): string[] | undefined {
  const sourced = parsed.sourced ?? [];
  if (!sourced.length || parsed.opaque.some((o) => o !== "source" && o !== ".") || sourced.length !== parsed.opaque.length)
    return undefined;
  // Anything on the line that may change the folder, HOME or how `source` works: only a full path is sure
  // (`if x; then cd y; fi; . ./z`), and a line that sets variables or the shell's options gets no Always at all. Checked on
  // the parsed words too, so quoting (`c''d`, `H''OME`) hides nothing.
  const programs = parsed.commands.map((c) => c.split(" ")[0]!.split("/").pop()!);
  if (programs.some((p) => SHELL_STATE.has(p))) return undefined;
  const movesFolder = /\b(cd|pushd|popd)\b|CDPATH/.test(command) || programs.some((p) => p === "cd" || p === "pushd" || p === "popd");
  const setsHome = /HOME/.test(command) || parsed.commands.some((c) => c.includes("HOME")) || !!parsed.assigned?.includes("HOME");
  if (sourced.some((f) => (f.startsWith("~/") ? setsHome : !isAbsolute(f) && movesFolder))) return undefined;
  // A file the same line writes (`cat > x.sh <<EOF …; . ./x.sh`): its content is new each time.
  const others = parsed.commands.filter((c) => !/^(source|\.) /.test(c));
  if (sourced.some((f) => others.some((c) => c.includes(f.split("/").pop()!)))) return undefined;
  const home = ctx.policy.home;
  return sourced.map((f) => {
    const p = absolutePath(f, ctx);
    return home && p.startsWith(home + "/") ? `~${p.slice(home.length)}` : p;
  });
}

function absolutePath(p: string, ctx: GuardContext): string {
  const expanded = expandHome(p, ctx.policy.home);
  return normalize(isAbsolute(expanded) ? expanded : resolve(ctx.cwd, expanded));
}

/**
 * Whether a call's result is content from outside: a web page or search, another service's tool, a curl or wget.
 * This affects later app changes. Direct URL checks are independent of prior reads.
 * KrewBot tools declare their own outside input (McpTool.untrusted).
 */
export function readsUntrusted(call: NeutralCall): boolean {
  if (call.kind === "bash") return parseShell(call.command).commands.some((c) => /^(\S*\/)?(curl|wget)( |$)/.test(c));
  return call.kind === "fetch" || call.kind === "search" || call.kind === "external";
}

/** The links a fetch, or a curl or wget in a command line, opens that carry data (a query, a long path). */
export function dataLinks(call: NeutralCall): URL[] {
  if (call.kind === "bash")
    return (literalReads(call.command) ?? parseShell(call.command).commands.flatMap((c) => fetchedUrls(c.replace(/^do /, "")))).filter(
      carriesData,
    );
  if (call.kind !== "fetch") return [];
  try {
    const u = new URL(call.url);
    return carriesData(u) ? [u] : [];
  } catch {
    return [];
  }
}

/**
 * Our tool's bare name as the model wrote it: without the engines' prefixes (`mcp__krewbot__`, OpenCode's `krewbot_`;
 * krewbot_status is a name of its own).
 */
export function bareTool(name: string): string {
  const n = name.replace(/^mcp__krewbot__/, "");
  return n.startsWith("krewbot_") && n !== "krewbot_status" ? n.slice("krewbot_".length) : n;
}

/**
 * One of our tools, called directly or through run_tool: a run_tool call is checked as the tool it runs, so every
 * check keyed by a tool's name (background passes' allow-lists, approvals) sees that tool.
 */
export function krewbotCall(tool: string, input: Record<string, unknown> | undefined): NeutralCall {
  const inner = tool === "run_tool" ? input?.name : undefined;
  return { kind: "krewbot", tool: typeof inner === "string" && inner ? bareTool(inner) : tool };
}

/** A stable key for "this exact call", used to let an approved call through once. */
export function callKey(call: NeutralCall): string {
  return JSON.stringify(call);
}
