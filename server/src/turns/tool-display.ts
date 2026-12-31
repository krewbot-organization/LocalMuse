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
      out = s("query") || s("title") || s("subject") || s("messageId") || "";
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

/** Verbs whose -ing and past forms aren't the regular ones (doubled consonant, irregular past). */
const IRREGULAR: Record<string, [string, string]> = {
  run: ["running", "ran"],
  read: ["reading", "read"],
  send: ["sending", "sent"],
  find: ["finding", "found"],
  write: ["writing", "wrote"],
  make: ["making", "made"],
  get: ["getting", "got"],
  keep: ["keeping", "kept"],
  forget: ["forgetting", "forgot"],
  go: ["going", "went"],
  choose: ["choosing", "chose"],
  take: ["taking", "took"],
  stop: ["stopping", "stopped"],
  set: ["setting", "set"],
  put: ["putting", "put"],
  log: ["logging", "logged"],
  plan: ["planning", "planned"],
  submit: ["submitting", "submitted"],
  show: ["showing", "showed"],
  tell: ["telling", "told"],
  do: ["doing", "did"],
  see: ["seeing", "saw"],
  pay: ["paying", "paid"],
  buy: ["buying", "bought"],
};
/** Verbs that start our tools' titles, connectors' names and the model's command descriptions, with regular forms. */
const REGULAR = new Set(
  (
    "add update change create delete remove cancel move complete copy check search list open close click press type " +
    "scroll select wait import install save post propose retire restart start draft disconnect correct finish suggest " +
    "offer edit fetch use look track ask share play pause schedule connect download upload call reply archive mark " +
    "label book invite accept decline rename attach summarize analyze review print convert compare count " +
    "query load reload sync fix test build clean format merge publish push pull clone fill pick ping verify watch " +
    "enter apply filter sort expand collapse dismiss sign switch scan browse visit gather collect note"
  ).split(" "),
);

/** "Add to To-do" → ["Adding to To-do", "Added to To-do"]; a phrase not starting with a known verb stays as it is. */
function conjugate(phrase: string): [string, string] {
  const m = /^(\S+)(.*)$/.exec(phrase);
  const word = m?.[1]!.toLowerCase() ?? "";
  const forms =
    IRREGULAR[word] ??
    (REGULAR.has(word)
      ? ([
          word.endsWith("ie") ? `${word.slice(0, -2)}ying` : /[^e]e$/.test(word) ? `${word.slice(0, -1)}ing` : `${word}ing`,
          word.endsWith("e") ? `${word}d` : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ied` : `${word}ed`,
        ] as [string, string])
      : undefined);
  if (!forms || !m) {
    // A connector's "Linear: List issues": its verb comes after the app's name.
    const app = /^([^:]{1,40}): (.+)$/.exec(phrase);
    if (app) return conjugate(app[2]!).map((p) => `${app[1]}: ${p}`) as [string, string];
    return [phrase, phrase];
  }
  const cap = (s: string) => (/^[A-Z]/.test(m[1]!) ? s[0]!.toUpperCase() + s.slice(1) : s);
  return [cap(forms[0]) + m[2], cap(forms[1]) + m[2]];
}

/**
 * A tool call in words (Muse's, owner 2026-12-13): what it's doing while it runs and what it did, its name's verb in
 * each form and the detail that names its object ("Searching the web: pizza" / "Searched the web: pizza"). A file
 * by its name, a page by its site; a command by the model's own description, never the command itself.
 * shortcut: English verb forms from a small table, until the apps are translated.
 */
export function toolPhrases(name: string, rawName: string, input: unknown): { doing: string; did: string } {
  const raw = canonicalToolName(rawName);
  const i = (input ?? {}) as Record<string, unknown>;
  if (raw === "Bash") {
    const described = typeof i.description === "string" && i.description.trim() ? oneLine(i.description, 120) : "";
    // A browser step with no description (a worker's, seen 2026-12-14): the site it goes to, else the browser.
    if (!described && typeof i.command === "string" && i.command.includes("browser-harness")) {
      const host = /https?:\/\/(?:www\.)?([^/"'\s?#]+)/.exec(i.command)?.[1];
      return host ? { doing: `Looking at ${host}`, did: `Looked at ${host}` } : { doing: "Using the browser", did: "Used the browser" };
    }
    const [doing, did] = conjugate(described || "Run a command");
    return { doing, did };
  }
  // A browser step by what the model said it's for ("Entering Stockholm as the destination").
  if (raw.startsWith("mcp__krewbot__browser_") && typeof i.intent === "string" && i.intent.trim()) {
    const [doing, did] = conjugate(oneLine(i.intent, 80));
    return { doing, did };
  }
  const summary = toolSummary(rawName, input);
  let detail = summary;
  if (["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(raw)) detail = summary.split("/").pop() ?? summary;
  if (raw === "WebFetch") detail = URL.canParse(summary) ? new URL(summary).hostname.replace(/^www\./, "") : summary;
  const [doing, did] = conjugate(name);
  return detail ? { doing: `${doing}: ${detail}`, did: `${did}: ${detail}` } : { doing, did };
}

/** A call's output when its reply ended before its result came (turn-runner.ts ReplyStream). */
export const CUT_OFF = "Stopped before it finished: it may not have run.";
/**
 * The engine's (Claude Code's) result for a call it didn't finish because the turn was interrupted, word for word. It
 * reads as if the person refused the call, but only KrewBot interrupts the engine (a stop, a limit not lifting soon:
 * claude-engine.ts; it runs without permission prompts, and a person's refusal comes from KrewBot's hooks with its own
 * reason), so the row says CUT_OFF instead. A refusal with the person's own words (", the user said: …") isn't this text.
 */
export const ENGINE_REJECTED =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
