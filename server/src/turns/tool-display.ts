// How tool activity is shown to the user: a friendly name and a one-line summary (design §6 parts).
import { bareTool } from "../permissions/guard.ts";

const NAMES: Record<string, string> = {
  Bash: "Run a command",
  Read: "Read a file",
  Write: "Write a file",
  Edit: "Edit a file",
  MultiEdit: "Edit a file",
  NotebookEdit: "Edit a notebook",
  Glob: "Find files",
  Grep: "Search files",
  WebFetch: "Read a web page",
  WebSearch: "Search the web",
  TodoWrite: "Update the plan",
  // Workers: the chat's agent starting one, or looking at its output.
  Agent: "Start a worker",
  TaskOutput: "Check on a worker",
  TaskStop: "Stop a worker",
};

/** OpenCode's tool names, mapped onto the Claude names above so both engines look the same. */
const OPENCODE: Record<string, string> = {
  shell: "Bash",
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  patch: "Edit",
  multiedit: "MultiEdit",
  glob: "Glob",
  grep: "Grep",
  list: "Glob",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  todoread: "TodoWrite",
  subagent: "Agent",
};

/** One name per tool whichever engine reported it. */
export function canonicalToolName(raw: string): string {
  if (OPENCODE[raw]) return OPENCODE[raw];
  if (raw.startsWith("krewbot_")) return `mcp__krewbot__${raw.slice("krewbot_".length)}`;
  return raw;
}

/** A run_tool call is shown as the tool it runs, with that tool's input. */
function unwrap(rawName: string, input: unknown): [string, unknown] {
  const i = input as { name?: unknown; input?: unknown } | undefined;
  if (canonicalToolName(rawName) !== "mcp__krewbot__run_tool" || typeof i?.name !== "string") return [rawName, input];
  return [`mcp__krewbot__${bareTool(i.name)}`, i.input];
}

/**
 * The name shown for a tool call. Our endpoint's tools (and connectors') carry their own titles: `title`
 * looks one up by the endpoint's name for it.
 */
export function friendlyToolName(rawName: string, title?: (name: string) => string | undefined, input?: unknown): string {
  const raw = canonicalToolName(unwrap(rawName, input)[0]);
  if (NAMES[raw]) return NAMES[raw];
  const ours = raw.startsWith("mcp__krewbot__") ? title?.(raw.slice("mcp__krewbot__".length)) : undefined;
  if (ours) return ours;
  // A connector's tool, proxied through our endpoint: "list issues (linear)".
  const conn = raw.match(/^mcp__krewbot__([a-z0-9_]+?)__(.+)$/);
  if (conn) return `${conn[2]!.replace(/_/g, " ")} (${conn[1]})`;
  const mcp = raw.match(/^mcp__([^_]+)__(.+)$/);
  if (mcp) return `${mcp[2]!.replace(/_/g, " ")} (${mcp[1]})`;
  return raw;
}

export function toolSummary(rawName: string, input: unknown): string {
  [rawName, input] = unwrap(rawName, input);
  const raw = canonicalToolName(rawName);
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof i[k] === "string" ? (i[k] as string) : k === "file_path" ? s("filePath") || s("path") : "");
  let out: string;
  switch (raw) {
    case "Bash":
      out = s("description") || s("command");
      break;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      out = s("file_path");
      break;
    case "NotebookEdit":
      out = s("notebook_path");
      break;
    case "Glob":
    case "Grep":
      out = s("pattern");
      break;
    case "WebFetch":
      out = s("url");
      break;
    case "WebSearch":
      out = s("query");
      break;
    case "Agent":
      out = s("description");
      break;
    default:
      out = s("query") || s("messageId") || "";
  }
  return oneLine(out, 160);
}

export function oneLine(s: string, max: number): string {
  const line = s.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + `\n… (${s.length - max} more characters)` : s;
}
