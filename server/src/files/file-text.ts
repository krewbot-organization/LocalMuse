// The text of a file from outside, read in a process of its own (read-file.ts): no network, limited memory and time,
// one file at a time. A broken or harmful file ends that process, never the server. Nothing is written to disk.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { lowPriority } from "../core/low-priority.ts";
import { disclaimed } from "../runtime/disclaim.ts";

const MB = 1024 * 1024;
/** Memory the reader's process may use. */
const READER_MEMORY = 512 * MB;
/** Left free for everything else: the kernel, out of memory, may otherwise end a bigger program than the reader. */
const SPARE = 100 * MB;
/** With less than this for it, it isn't started: ordinary files took up to 125 MB (measured on Linux). */
const LEAST = 150 * MB;

/** Milliseconds until it's tried once more when there was too little. */
const AGAIN = 1_500;

/** What's free on this machine, or within the container's own limit (Linux; elsewhere the system makes room itself). */
export function free(): number {
  if (process.platform !== "linux") return Infinity;
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const machine = Number(/^MemAvailable:\s+(\d+) kB/m.exec(read("/proc/meminfo"))?.[1] ?? Infinity) * 1024;
  const limit = Number(read("/sys/fs/cgroup/memory.max").trim() || Infinity);
  if (!Number.isFinite(limit)) return machine;
  // What it keeps of files can be dropped.
  const files = [...read("/sys/fs/cgroup/memory.stat").matchAll(/^(?:in)?active_file (\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0);
  return Math.min(machine, limit - Number(read("/sys/fs/cgroup/memory.current")) + files);
}

export type FileKind = "pdf" | "word" | "excel" | "text" | "html";
/** The reader's other work on files from outside: a PDF's pages counted, PDFs joined (pdf-combine.ts). */
export type ReaderMode = "pdf-pages" | "pdf-join";
const PROBLEMS = ["scan", "password", "old", "broken", "big", "slow", "memory", "hungry", "failed"] as const;
export interface FileText {
  text?: string;
  /** Only the first part: the file has more text than is kept. */
  cut?: boolean;
  /** Of a PDF's pages, how many have no text that can be read (pictures). */
  blank?: number;
  pages?: number;
  /** Why there's no text. "memory": too little was free to start; "hungry": this file needed more than there was. */
  problem?: (typeof PROBLEMS)[number];
}

const KINDS: Record<string, FileKind> = {
  pdf: "pdf",
  docx: "word",
  xlsx: "excel",
  txt: "text",
  md: "text",
  csv: "text",
  tsv: "text",
  htm: "html",
  html: "html",
  ics: "text",
};
const TYPES: Record<string, FileKind> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "word",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "excel",
  "text/plain": "text",
  "text/csv": "text",
  "text/html": "html",
  "text/calendar": "text",
};

/** What kind of file it is, by its name, else its type; undefined for one that isn't read (a photo, a zip). */
export function fileKind(name: string, type: string): FileKind | undefined {
  return KINDS[name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ""] ?? TYPES[type.toLowerCase()];
}

const COMPILED = Bun.main.includes("$bunfs") || Bun.main.includes("~BUN");
/**
 * macOS's sandbox for the reader: no network, no files written, none of the person's read (their home folder, where the
 * server keeps its own too), no other programs started, signalled or asked to do something. `own`: where its code is.
 */
export function macProfile(own: string, home = homedir()): string {
  const path = (p: string) => `(subpath ${JSON.stringify(p)})`;
  return [
    '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath "/dev"))',
    `(deny file-read-data ${path(home)})(allow file-read-data ${path(own)} (literal ${JSON.stringify(process.execPath)}))`,
    `(deny process-fork)(deny process-exec*)(allow process-exec* (literal ${JSON.stringify(process.execPath)}))`,
    "(deny signal)(allow signal (target self))(deny appleevent-send)(deny lsopen)(deny mach-lookup)",
  ].join("");
}

/** Exported for the tests. */
export function command(kind: FileKind | ReaderMode): string[] {
  const reader = COMPILED
    ? [process.execPath, "read-file", kind]
    : [process.execPath, "--smol", join(import.meta.dir, "read-file.ts"), kind];
  const own = COMPILED ? dirname(process.execPath) : join(import.meta.dir, "../..");
  const argv = process.platform === "darwin" ? disclaimed(["/usr/bin/sandbox-exec", "-p", macProfile(own), ...reader]) : reader;
  // The server's own time limit ends with the server: a reader that never ends would go on without it.
  return ["/bin/sh", "-c", 'ulimit -t 60; exec "$@"', "sh", ...argv];
}

let last: Promise<unknown> = Promise.resolve();

/**
 * In at most `ms` once its turn comes, which it waits for until `end` (a time): "failed" when it doesn't come. Not
 * "slow": that's the file's own doing.
 */
export async function fileText(data: Uint8Array, kind: FileKind, ms: number, end = Date.now() + ms): Promise<FileText> {
  let started = false;
  const run = last.then(async (): Promise<FileText> => {
    const until = Math.min(Date.now() + ms, end);
    const left = () => until - Date.now();
    if (left() <= 0) return { problem: "failed" };
    started = true;
    const got = await readIn(command(kind), data, left());
    if ((got.problem !== "memory" && got.problem !== "hungry") || left() < 2 * AGAIN) return got;
    // Something else may only have needed it for a moment.
    await Bun.sleep(AGAIN);
    const again = await readIn(command(kind), data, left());
    return again.problem === "slow" ? got : again;
  });
  last = run.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, end - Date.now()))));
  await Promise.race([run, late]).finally(() => clearTimeout(timer));
  return started ? run : { problem: "failed" };
}

/** The most the reader answers with: 2 million characters, each written as "\\u0000" at worst. */
const ANSWER = 13 * 1024 * 1024;

/** Exported for the tests, which give it a process that misbehaves. */
export async function readIn(argv: string[], data: Uint8Array, ms: number, memory = READER_MEMORY, room = free()): Promise<FileText> {
  const got = await runReader(argv, data, ms, ANSWER, memory, room);
  if ("problem" in got) return { problem: got.problem };
  try {
    return checked(JSON.parse(got.bytes.toString("utf8")));
  } catch {
    return { problem: "failed" };
  }
}

/**
 * Another piece of work for the reader's process (a ReaderMode), taking turns with the reading of files: its answer as it
 * came, at most `max` bytes, or why there's none.
 */
export async function inReader(
  mode: ReaderMode,
  data: Uint8Array,
  ms: number,
  max: number,
): Promise<{ bytes: Buffer } | { problem: NonNullable<FileText["problem"]> }> {
  const run = last.then(() => runReader(command(mode), data, ms, max));
  last = run.catch(() => {});
  return run;
}

/** The reader's process run on `data`: what it wrote, or why not. */
async function runReader(
  argv: string[],
  data: Uint8Array,
  ms: number,
  max: number,
  memory = READER_MEMORY,
  room = free(),
): Promise<{ bytes: Buffer } | { problem: NonNullable<FileText["problem"]> }> {
  const allowed = Math.min(memory, room - SPARE);
  if (allowed < LEAST) return { problem: "memory" };
  // In a process group of its own: stopped with whatever it may have started.
  const proc = Bun.spawn(lowPriority(argv), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: { PATH: process.env.PATH ?? "" },
    detached: true,
  });
  const answer = proc.stdout.getReader();
  let stopped: FileText["problem"];
  const stop = (why: FileText["problem"]) => {
    stopped ??= why;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
    void answer.cancel().catch(() => {});
  };
  const timer = setTimeout(() => stop("slow"), ms);
  // For want of memory here, not because of the file.
  const watch = setInterval(
    () => void overMemory(proc.pid, allowed).then((above) => above && stop(allowed < memory ? "hungry" : "big")),
    process.platform === "linux" ? 25 : 100,
  );
  // Once it has ended there's nothing more to wait for, even if something holds its output open.
  let grace: ReturnType<typeof setTimeout> | undefined;
  let over = false;
  void proc.exited.then(() => !over && (grace = setTimeout(() => stop("failed"), 2_000)));
  try {
    proc.stdin.write(data);
    void Promise.resolve(proc.stdin.end()).catch(() => undefined);
    const parts: Uint8Array[] = [];
    let size = 0;
    for (let part = await answer.read(); !part.done; part = await answer.read()) {
      parts.push(part.value);
      if ((size += part.value.length) > max) stop("failed");
    }
    if (stopped) return { problem: stopped };
    // Ended without an answer: it crashed, or the machine was out of memory.
    if ((await proc.exited) !== 0 || !size) return { problem: "failed" };
    return { bytes: Buffer.concat(parts) };
  } catch {
    return { problem: stopped ?? "failed" };
  } finally {
    over = true;
    clearTimeout(timer);
    clearInterval(watch);
    clearTimeout(grace);
  }
}

/** Its answer, taken only as far as it's one: it read a stranger's file. */
function checked(answer: unknown): FileText {
  const { text, cut, blank, pages, problem } = (answer ?? {}) as Record<string, unknown>;
  if (typeof text !== "string") return { problem: PROBLEMS.find((p) => p === problem) ?? "failed" };
  return { text, ...(cut === true ? { cut } : {}), ...(typeof blank === "number" && typeof pages === "number" ? { blank, pages } : {}) };
}

async function overMemory(pid: number, limit: number): Promise<boolean> {
  if (process.platform === "linux") {
    try {
      return Number(/^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) * 1024 > limit;
    } catch {
      return false; // it's gone
    }
  }
  const ps = Bun.spawn(lowPriority(["/bin/ps", "-o", "rss=", "-p", String(pid)]), { stdout: "pipe", stderr: "ignore" });
  return Number(await new Response(ps.stdout).text()) * 1024 > limit;
}
