import { isAbsolute, normalize, resolve } from "node:path";
import { expandHome, forbiddenGroup, matchRule, strictest, type CompiledPolicy, type Tier } from "./policy.ts";
import { commandScope, folderOf, KINDS, type KindId } from "./kinds.ts";
import { parseShell } from "./shell-parse.ts";

/**
 * An engine-neutral tool call. Engine adapters translate their native tool calls into this shape
 * before asking the guard (design §9: one policy, guard logic in our server, thin adapters).
 */
export type NeutralCall =
  | { kind: "bash"; command: string }
  | { kind: "read"; path: string }
  | { kind: "edit"; path: string }
  | { kind: "fetch"; url: string }
  | { kind: "search"; query: string } // the engine's own web search (Claude Code's WebSearch)
  | { kind: "krewbot"; tool: string } // our own MCP tools, by bare name; they enforce argument rules themselves (layer A)
  | { kind: "safe" } // engine-internal tools with no side effects (todo lists, tool search)
  | { kind: "worker"; title: string; brief: string } // starts a worker (workers D4); each of its calls is checked as usual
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
    const rule = matchRule(ctx.policy.bash, expandHome(cmd, ctx.policy.home));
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
  if (parsed.opaque.length) {
    if (tier === "allow") worst = `contains ${parsed.opaque.join(", ")}`;
    tier = "ask";
    asks.set("shell-code ", { kind: "shell-code", scope: "" });
  }
  const v: Verdict = { tier, reason: reasonFor(tier, worst || command), action: command };
  if (tier === "ask" && asks.size) v.asks = [...asks.values()];
  if (asks.size === 1) Object.assign(v, [...asks.values()][0]);
  return v;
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

function absolutePath(p: string, ctx: GuardContext): string {
  const expanded = expandHome(p, ctx.policy.home);
  return normalize(isAbsolute(expanded) ? expanded : resolve(ctx.cwd, expanded));
}

/** A stable key for "this exact call", used to let an approved call through once. */
export function callKey(call: NeutralCall): string {
  return JSON.stringify(call);
}
