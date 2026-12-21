// What the file reader's process (read-file.ts) gives up before it reads a file from outside: the network, opening or
// changing files, starting or signalling other processes, and memory beyond a limit. On Linux the process does it to
// itself, for good; on a Mac the server starts it in macOS's sandbox. On both the server watches the memory it uses
// (file-text.ts). Everything the reader needs is loaded before.
import { dlopen, ptr } from "bun:ffi";
import { readFileSync, writeFileSync } from "node:fs";

/**
 * Address space the reader may take on top of what it starts with (Linux). The server stops it well before, by the memory
 * it really uses (file-text.ts); this ends a burst too sudden for that. Bun starts with more set aside than it uses, which
 * this doesn't count: it ended at 0.9 to 1.1 GB (measured with Bun 1.4.5 on x64).
 */
const EXTRA_ADDRESSES = 256 * 1024 * 1024;

/** The system calls it loses, by number. */
const DENIED = {
  x64: [
    ...[41, 53, 425], // socket, socketpair, io_uring_setup
    ...[2, 85, 257, 437, 304], // open, creat, openat, openat2, open_by_handle_at
    ...[76, 82, 83, 84, 86, 87, 88, 90, 92, 94, 133], // truncate, rename, mkdir, rmdir, link, unlink, symlink, chmod, chown, lchown, mknod
    ...[258, 259, 260, 263, 264, 265, 266, 268, 316, 452], // the same relative to a folder
    ...[57, 58, 59, 322], // fork, vfork, execve, execveat
    ...[62, 200, 129, 297, 424, 434, 438], // kill, tkill, rt_sigqueueinfo, rt_tgsigqueueinfo, pidfd_send_signal, pidfd_open, pidfd_getfd
    ...[101, 310, 311, 302, 109, 112], // ptrace, process_vm_readv, process_vm_writev, prlimit64, setpgid, setsid
  ],
  arm64: [
    ...[198, 199, 425],
    ...[56, 437, 265],
    ...[45, 33, 34, 35, 36, 37, 38, 53, 54, 276, 452], // truncate; mknodat, mkdirat, unlinkat, symlinkat, linkat, renameat, fchmodat, fchownat, renameat2, fchmodat2
    ...[221, 281],
    ...[129, 130, 138, 240, 424, 434, 438],
    ...[117, 270, 271, 261, 154, 157],
  ],
};
const CALLS = {
  x64: { prlimit: 302, seccomp: 317, clone: 56, tgkill: 234, architecture: 0xc000003e },
  arm64: { prlimit: 261, seccomp: 277, clone: 220, tgkill: 131, architecture: 0xc00000b7 },
};
const CLONE3 = 435;

/** Throws when it can't: then nothing may be read. */
export function lockDown(): void {
  if (process.platform === "darwin") return;
  const arch = process.arch;
  if (process.platform !== "linux" || (arch !== "x64" && arch !== "arm64")) throw new Error("No lockdown on this system");
  const [call, denied] = [CALLS[arch], DENIED[arch]];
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

  const size = Number(/^VmSize:\s+(\d+) kB/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1]) * 1024;
  if (!size) throw new Error("No memory limit");
  const limit = BigInt(size + EXTRA_ADDRESSES);
  const RLIMIT_AS = 9;
  if (Number(c.syscall(call.prlimit, 0, RLIMIT_AS, new BigUint64Array([limit, limit]), null)) !== 0) throw new Error("No memory limit");

  // A seccomp filter: another architecture's calls end the process, the denied ones fail with EPERM.
  const [LOAD, EQUAL, AT_LEAST, HAS_BIT, RETURN] = [0x20, 0x15, 0x35, 0x45, 0x06];
  const [ALLOW, EPERM, ENOSYS, KILL] = [0x7fff0000, 0x00050001, 0x00050026, 0x80000000];
  const [NUMBER, ARCHITECTURE, FIRST_ARGUMENT] = [0, 4, 16];
  const CLONE_THREAD = 0x10000;
  const program: Array<[op: number, yes: number, no: number, value: number]> = [
    [LOAD, 0, 0, ARCHITECTURE],
    [EQUAL, 1, 0, call.architecture],
    [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, NUMBER],
    // x86's other numbering of the same calls.
    [AT_LEAST, 0, 1, 0x40000000],
    [RETURN, 0, 0, EPERM],
    ...denied.flatMap((n): Array<[number, number, number, number]> => [
      [EQUAL, 0, 1, n],
      [RETURN, 0, 0, EPERM],
    ]),
    // Its flags can't be read here: as if the kernel were too old for it, so clone is used.
    [EQUAL, 0, 1, CLONE3],
    [RETURN, 0, 0, ENOSYS],
    // New threads, not processes.
    [EQUAL, 0, 4, call.clone],
    [LOAD, 0, 0, FIRST_ARGUMENT],
    [HAS_BIT, 0, 1, CLONE_THREAD],
    [RETURN, 0, 0, ALLOW],
    [RETURN, 0, 0, EPERM],
    // Signals to its own threads only (the garbage collector's).
    [EQUAL, 0, 3, call.tgkill],
    [LOAD, 0, 0, FIRST_ARGUMENT],
    [EQUAL, 1, 0, process.pid],
    [RETURN, 0, 0, EPERM],
    [RETURN, 0, 0, ALLOW],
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
  if (Number(c.syscall(call.seccomp, SET_FILTER, ALL_THREADS, header, null)) !== 0) throw new Error("No lockdown");
}
