// The tools each engine session was offered in its latest model request, as the model proxy saw them. A call to a
// name the session wasn't offered, and that isn't one of KrewBot's (those go through run_tool, unlisted-tools.ts),
// can't run: the model made the name up. It is refused with the nearest real name, rather than asked about on a card
// (a card for a tool that doesn't exist, which approved could only fail, and "Always" would keep a rule for it).

/** How many sessions' lists are kept (the newest). */
const KEPT = 500;

export class OfferedTools {
  private readonly bySession = new Map<string, ReadonlySet<string>>();

  /** A model request of `session` offered these tool names. */
  record(session: string, names: ReadonlySet<string>): void {
    if (!session || !names.size) return;
    this.bySession.delete(session);
    this.bySession.set(session, names);
    if (this.bySession.size > KEPT) this.bySession.delete(this.bySession.keys().next().value!);
  }

  /** What `session` was offered in its latest request; undefined when unknown (then nothing is refused). */
  of(session: string): ReadonlySet<string> | undefined {
    return this.bySession.get(session);
  }
}

/** A name's words, in order: "searchMemory", "search-memory" and "search_memory" all give search, memory. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = up;
    }
  }
  return row[b.length]!;
}

/**
 * The real tools closest to `name` (at most two): the same words in any order, or the name one or two letters off.
 * `candidates` are names as the model calls them.
 */
export function nearestTools(name: string, candidates: Iterable<string>): string[] {
  const bare = (n: string) => n.replace(/^mcp__krewbot__/, "").replace(/^krewbot_/, "");
  const want = words(bare(name));
  const key = [...want].sort().join("_");
  const scored: Array<[number, string]> = [];
  for (const c of new Set(candidates)) {
    const have = words(bare(c));
    if (!have.length) continue;
    if ([...have].sort().join("_") === key) scored.push([0, c]);
    else {
      const d = editDistance(want.join("_"), have.join("_"));
      if (want.join("_").length >= 5 && d <= 2) scored.push([d, c]);
    }
  }
  return scored
    .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]))
    .slice(0, 2)
    .map(([, c]) => c);
}

/** find_tools and run_tool: never run through run_tool. */
const notViaRunTool = (name: string) => name === "find_tools" || name === "run_tool";

/** What the model is told for a call to `name`, which doesn't exist; `offered`: the session's tools. */
export function unknownToolReason(name: string, offered: ReadonlySet<string>, krewbot: readonly string[]): string {
  // One of KrewBot's that is listed, called without its prefix (find_tools and run_tool can't go through run_tool).
  const bare = name.replace(/^mcp__krewbot__/, "");
  if (krewbot.includes(bare) && offered.has(`krewbot_${bare}`)) return `There's no tool named ${name}: call krewbot_${bare}.`;
  const canRunTool = offered.has("krewbot_run_tool");
  // KrewBot's own and apps' tools, as this session calls them: listed ones by their name, the others through run_tool
  // (only when it has run_tool: a name it can't call is no help).
  const reachable = krewbot.flatMap((n) => (offered.has(`krewbot_${n}`) ? [`krewbot_${n}`] : canRunTool && !notViaRunTool(n) ? [n] : []));
  const candidates = [...offered, ...reachable];
  // One of KrewBot's, called by its bare name but not listed here: it runs through run_tool.
  if (canRunTool && krewbot.includes(name) && !notViaRunTool(name))
    return `${name} isn't listed here: call krewbot_run_tool with name "${name}".`;
  const near = nearestTools(name, candidates);
  const how = (n: string) => (offered.has(n) ? n : canRunTool ? `${n} (through run_tool)` : n);
  const hint = near.length
    ? ` Did you mean ${near.map(how).join(" or ")}?`
    : offered.has("krewbot_find_tools")
      ? " Use krewbot_find_tools to look for one."
      : "";
  return `There's no tool named ${name}.${hint}`;
}
