// The text of a file from outside, read in a process of its own (read-file.ts): no network, limited memory and time,
// one file at a time. A broken or harmful file ends that process, never the server. Nothing is written to disk.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lowPriority } from "../core/low-priority.ts";
import { disclaimed } from "../runtime/disclaim.ts";

/** Memory the reader's process may use. */
const READER_MEMORY = 512 * 1024 * 1024;

export type FileKind = "pdf" | "word" | "excel" | "text" | "html";
export interface FileText {
  text?: string;
  /** Only the first part: the file has more text than is kept. */
  cut?: boolean;
  /** Why there's no text. */
  problem?: "scan" | "password" | "old" | "broken" | "big" | "slow" | "failed";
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
/** macOS's sandbox for the reader: no network, no files written, no other programs started from it. */
const MAC_PROFILE = '(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)(allow file-write* (subpath "/dev"))';

function command(kind: FileKind): string[] {
  const reader = COMPILED
    ? [process.execPath, "read-file", kind]
    : [process.execPath, "--smol", join(import.meta.dir, "read-file.ts"), kind];
  return process.platform === "darwin" ? disclaimed(["/usr/bin/sandbox-exec", "-p", MAC_PROFILE, ...reader]) : reader;
}

let last: Promise<unknown> = Promise.resolve();

/** Within `ms`, the wait for its turn included. */
export async function fileText(data: Uint8Array, kind: FileKind, ms: number): Promise<FileText> {
  const end = Date.now() + ms;
  const run = last.then((): FileText | Promise<FileText> => {
    const left = end - Date.now();
    return left > 0 ? readIn(command(kind), data, left) : { problem: "slow" };
  });
  last = run.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<FileText>((r) => (timer = setTimeout(() => r({ problem: "slow" }), ms + 100)));
  return Promise.race([run, late]).finally(() => clearTimeout(timer));
}

/** Exported for the tests, which give it a process that misbehaves. */
export async function readIn(argv: string[], data: Uint8Array, ms: number, memory = READER_MEMORY): Promise<FileText> {
  const proc = Bun.spawn(lowPriority(argv), { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH ?? "" } });
  let stopped: FileText["problem"];
  const stop = (why: FileText["problem"]) => {
    stopped ??= why;
    proc.kill("SIGKILL");
  };
  const timer = setTimeout(() => stop("slow"), ms);
  const watch = setInterval(() => void overMemory(proc.pid, memory).then((over) => over && stop("big")), 100);
  try {
    proc.stdin.write(data);
    void Promise.resolve(proc.stdin.end()).catch(() => undefined);
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (stopped) return { problem: stopped };
    // Out of memory ends it without an answer.
    if (code !== 0 || !out) return { problem: "broken" };
    return JSON.parse(out) as FileText;
  } catch {
    return { problem: stopped ?? "failed" };
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
  }
}

async function overMemory(pid: number, limit: number): Promise<boolean> {
  if (process.platform === "linux") {
    try {
      return Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096 > limit;
    } catch {
      return false; // it's gone
    }
  }
  const ps = Bun.spawn(lowPriority(["/bin/ps", "-o", "rss=", "-p", String(pid)]), { stdout: "pipe", stderr: "ignore" });
  return Number(await new Response(ps.stdout).text()) * 1024 > limit;
}
