// Wrong argument names (owner, 2026-12-23): a model that sends `file_path` where a tool takes `path` was told only
// "path: missing" (the unknown name dropped unseen) and sent the same call again, hundreds of times. The answer now
// names what it sent that the tool doesn't take, what's missing, and the names the tool does take.

export interface ArgShape {
  /** Every argument the tool takes, in its own order. */
  known: string[];
  required: string[];
  /** A line about an argument, for one that's missing. */
  about?: Record<string, string>;
}

/**
 * OpenCode's own tools as it lists them to the model (2.3.2; the opencode e2e test checks these against its list).
 * Only those KrewBot turns on.
 */
export const OPENCODE_TOOL_ARGS: Record<string, ArgShape> = {
  read: { known: ["path", "offset", "limit"], required: ["path"] },
  write: { known: ["path", "content"], required: ["path", "content"] },
  edit: { known: ["path", "oldString", "newString", "replaceAll"], required: ["path", "oldString", "newString"] },
  grep: { known: ["pattern", "path", "include", "literal", "caseSensitive", "limit"], required: ["pattern"] },
  shell: { known: ["command", "workdir", "timeout", "background"], required: ["command"] },
  webfetch: { known: ["url", "format", "timeout"], required: ["url"] },
  skill: { known: ["id"], required: ["id"] },
};

/** What's wrong with the arguments' names (unknown, missing), or undefined when every required one is there. */
export function argNamesProblem(tool: string, args: unknown, shape: ArgShape): string | undefined {
  const given = args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : [];
  const missing = shape.required.filter((k) => !given.includes(k));
  if (!missing.length) return undefined;
  const unknown = given.filter((k) => !shape.known.includes(k));
  const lines = [`Invalid arguments for ${tool}:`];
  for (const k of unknown) {
    const meant = closest(k, missing, unknown.length === 1 && missing.length === 1);
    lines.push(`- ${k}: ${tool} has no argument by that name${meant ? `; use ${meant}` : ""}.`);
  }
  for (const k of missing) lines.push(`- ${k}: required, and missing.${shape.about?.[k] ? ` ${shape.about[k]}` : ""}`);
  const takes = shape.known.map((k) => (shape.required.includes(k) ? `${k} (required)` : k)).join(", ");
  lines.push(`${tool} takes: ${takes}. Call it again with those names.`);
  return lines.join("\n");
}

/** The missing name an unknown one was likely meant as: one inside the other (file_path, path), or the only pair. */
function closest(unknown: string, missing: string[], only: boolean): string | undefined {
  const u = unknown.toLowerCase().replace(/[^a-z]/g, "");
  const hit = missing.find((m) => {
    const n = m.toLowerCase().replace(/[^a-z]/g, "");
    return u.includes(n) || n.includes(u);
  });
  return hit ?? (only ? missing[0] : undefined);
}
