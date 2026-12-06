/** The CPU niceness of the work the server starts on Linux (the server itself stays at 0). */
export const WORK_NICE = 10;
/** The work's oom_score_adj on Linux: the kernel kills it before the server (which stays at 0). */
export const WORK_OOM_SCORE_ADJ = 500;

/**
 * `argv`, to run as work below the server: on Linux (a hosted machine), at nice 10 and oom_score_adj 500, so a
 * machine throttled to its CPU baseline still gives the server the little it needs first (replies, timers, the
 * relay link), and out of memory the kernel kills the work, not the server. Everything the process starts inherits
 * both: the engines (so the agent's commands), the browser and its renderers, ffmpeg, builds. The pid stays the
 * started command's (`sh` and `nice` exec into it). Elsewhere (a Mac, where the browser can be the person's own
 * Chrome) `argv` is unchanged.
 *
 * Every process the server starts goes through this, unless it's part of the server itself (its network link, a
 * step it blocks on): low-priority.test.ts lists those.
 */
export function lowPriority(argv: string[], platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "linux") return argv;
  return [
    "/bin/sh",
    "-c",
    // Raising one's own oom_score_adj needs no privilege; where /proc can't be written, the command still runs.
    `{ echo ${WORK_OOM_SCORE_ADJ} > /proc/self/oom_score_adj; } 2>/dev/null; exec nice -n ${WORK_NICE} "$@"`,
    "sh",
    ...argv,
  ];
}
