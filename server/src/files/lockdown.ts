// What the file reader's process (read-file.ts) gives up before it opens a file from outside: the network, starting
// other programs, and memory beyond a limit. On Linux the process does it to itself, for good; on a Mac the server
// starts it in macOS's sandbox. On both the server watches the memory it uses (file-text.ts).
import { dlopen, ptr } from "bun:ffi";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Address space the reader may take on top of what it starts with (Linux). The server stops it well before, by the memory
 * it really uses (file-text.ts); this ends a burst too sudden for that. Bun starts with more set aside than it uses, which
 * this doesn't count: it ended at 0.9 to 1.1 GB (measured with Bun 1.4.5 on x64).
 */
const EXTRA_ADDRESSES = 256 * 1024 * 1024;

/** Throws when it can't: then nothing may be read. */
export function lockDown(): void {
  if (process.platform === "darwin") return;
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("No lockdown on this system");
  const x64 = process.arch === "x64";
  const call = x64 ? { prlimit: 302, seccomp: 317 } : { prlimit: 261, seccomp: 277 };
  // socket, socketpair, execve, execveat, io_uring_setup (it can open sockets too), ptrace, process_vm_readv/writev.
  const denied = x64 ? [41, 53, 59, 322, 425, 101, 310, 311] : [198, 199, 221, 281, 425, 117, 270, 271];
  try {
    // Out of memory, the kernel ends this first: before the server, the engines and the browser (core/low-priority.ts).
    writeFileSync("/proc/self/oom_score_adj", "1000");
  } catch {
    // Where /proc can't be written, it's as low as the rest of the work.
  }
  const { symbols: c } = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    syscall: { args: ["i64", "u64", "u64", "ptr", "ptr"], returns: "i64" },
  });

  const now = Number(readFileSync("/proc/self/statm", "utf8").split(" ")[0]) * 4096;
  const limit = BigInt(now + EXTRA_ADDRESSES);
  const RLIMIT_AS = 9;
  if (Number(c.syscall(call.prlimit, 0, RLIMIT_AS, new BigUint64Array([limit, limit]), null)) !== 0) throw new Error("No memory limit");

  // A seccomp filter: another architecture's calls end the process, the denied ones fail with EPERM.
  const [LOAD, JUMP_EQ, JUMP_GE, RETURN] = [0x20, 0x15, 0x35, 0x06];
  const [ALLOW, EPERM, KILL] = [0x7fff0000, 0x00050001, 0x80000000];
  const program: Array<[op: number, yes: number, no: number, value: number]> = [
    [LOAD, 0, 0, 4], // the architecture
    [JUMP_EQ, 1, 0, x64 ? 0xc000003e : 0xc00000b7],
    [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, 0], // the call's number
    [JUMP_GE, denied.length + 1, 0, 0x40000000], // x86's other numbering of the same calls
    ...denied.map((n, i): [number, number, number, number] => [JUMP_EQ, denied.length - i, 0, n]),
    [RETURN, 0, 0, ALLOW],
    [RETURN, 0, 0, EPERM],
  ];
  const code = new DataView(new ArrayBuffer(program.length * 8));
  program.forEach(([op, yes, no, value], i) => {
    code.setUint16(i * 8, op, true);
    code.setUint8(i * 8 + 2, yes);
    code.setUint8(i * 8 + 3, no);
    code.setUint32(i * 8 + 4, value, true);
  });
  const bytes = new Uint8Array(code.buffer);
  const header = new BigUint64Array([BigInt(program.length), BigInt(ptr(bytes))]);
  const [PR_SET_NO_NEW_PRIVS, SET_FILTER, ALL_THREADS] = [38, 1, 1];
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) throw new Error("No lockdown");
  if (Number(c.syscall(call.seccomp, SET_FILTER, ALL_THREADS, header, null)) !== 0) throw new Error("No network lockdown");
}
