/** The CPU niceness of the work the server starts on Linux (the server itself stays at 0). */
export const WORK_NICE = 10;
import { readFileSync, writeFileSync } from "node:fs";

/**
 * How far above the server's own oom_score_adj the work's is on Linux, so the kernel kills it before the server
 * (whatever the server started at: 0 in the container, 500 on some CI runners). At most 1000, the kernel's top.
 */
export const WORK_OOM_SCORE_ADJ = 500;

/** The work's oom_score_adj: the server's own plus WORK_OOM_SCORE_ADJ, at most 1000. */
export function workOomScoreAdj(own = serverOomScoreAdj()): number {
  return Math.min(1000, own + WORK_OOM_SCORE_ADJ);
}

let ownOomScoreAdj: number | undefined;
/** The server's own oom_score_adj (read once: it doesn't change); 0 where /proc can't be read. */
function serverOomScoreAdj(): number {
  if (ownOomScoreAdj === undefined) {
    try {
      ownOomScoreAdj = Number(readFileSync("/proc/self/oom_score_adj", "utf8").trim()) || 0;
    } catch {
      ownOomScoreAdj = 0;
    }
  }
  return ownOomScoreAdj;
}

/**
 * Raises these processes' oom_score_adj to the work's where it's lower (Linux). Chrome sets its own: its browser
 * process and zygotes back to 0 (the server's in the container), its renderers to 300 and utilities to 200 (measured
 * on the image's Chromium, 2026-12-05), so what it inherited from lowPriority doesn't hold for it. Never lowers one;
 * a process that's gone or can't be written is left as it is.
 */
export function raiseToWork(pids: number[], platform: NodeJS.Platform = process.platform): void {
  if (platform !== "linux") return;
  const work = workOomScoreAdj();
  for (const pid of pids) {
    try {
      const path = `/proc/${pid}/oom_score_adj`;
      if (Number(readFileSync(path, "utf8").trim()) < work) writeFileSync(path, String(work));
    } catch {
      // gone, or not ours
    }
  }
}

/**
 * `argv`, to run as work below the server: on Linux (a hosted machine), at nice 10 and oom_score_adj 500 above the
 * server's own (workOomScoreAdj), so a
 * machine throttled to its CPU baseline still gives the server the little it needs first (replies, timers, the
 * relay link), and out of memory the kernel kills the work, not the server. Everything the process starts inherits
 * both: the engines (so the agent's commands), the browser and its renderers, ffmpeg, builds. The pid stays the
 * started command's (`sh` and `nice` exec into it). Elsewhere (a Mac, where the browser can be the person's own
 * Chrome) `argv` is unchanged.
 *
 * Every process the server starts goes through this, unless it's part of the server itself (its network link, a
 * step it blocks on): low-priority.test.ts lists those.
 */
/**
 * `cgroup`: a memory cgroup's `cgroup.procs` the command joins first, with everything it starts (the browser's memory
 * cap, browser-cgroup.sh). Where it can't be written, the command still runs, uncapped.
 */
export function lowPriority(argv: string[], platform: NodeJS.Platform = process.platform, serverOom?: number, cgroup?: string): string[] {
  if (platform !== "linux") return argv;
  const join = cgroup ? `{ echo $$ > '${cgroup.replaceAll("'", "")}'; } 2>/dev/null; ` : "";
  return [
    "/bin/sh",
    "-c",
    // Raising one's own oom_score_adj needs no privilege; where /proc can't be written, the command still runs.
    `${join}{ echo ${workOomScoreAdj(serverOom)} > /proc/self/oom_score_adj; } 2>/dev/null; exec nice -n ${WORK_NICE} "$@"`,
    "sh",
    ...argv,
  ];
}
