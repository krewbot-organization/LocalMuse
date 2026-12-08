// Stopping what the engines started (decisions of 2026-11-15): when full access is turned off, the engines'
// process trees stop at once, so nothing keeps running with full access. A tree is read with `ps` (pid → parent)
// before anything is stopped: once an engine exits, what it started is handed to launchd and can't be traced.
// A job detached with `nohup … &` whose command already returned isn't in any tree any more (a known gap, chosen
// over wrapping every command).

/** Every live process in these trees: the roots and all their descendants (never this process: `treeOf([process.pid])`
 * is everything it started). */
import { systemBin } from "../core/system-bin.ts";
export function treeOf(roots: number[]): number[] {
  const r = Bun.spawnSync([systemBin("ps"), "-axo", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
  const children = new Map<number, number[]>();
  for (const line of r.stdout.toString().split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid && ppid !== undefined) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const live = new Set<number>([...children.values()].flat());
  const out = new Set<number>();
  const todo = roots.filter((p) => live.has(p));
  while (todo.length) {
    const p = todo.pop()!;
    if (out.has(p)) continue;
    // This process itself is never in a tree (as a root, only its descendants are).
    if (p !== process.pid) out.add(p);
    todo.push(...(children.get(p) ?? []));
  }
  return [...out];
}

/** Stops these processes: TERM now, KILL two seconds later for any still there. */
export function stopProcesses(pids: number[]): void {
  const signal = (sig: NodeJS.Signals) => {
    for (const p of pids) {
      try {
        process.kill(p, sig);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  if (pids.length) setTimeout(() => signal("SIGKILL"), 2_000).unref?.();
}
