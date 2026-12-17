import { dlopen, FFIType as T } from "bun:ffi";

// A synchronous in-process read keeps admission atomic. Never launch a subprocess in the request queue.
function load() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    sysctlbyname: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.u64], returns: T.i32 },
  });
}

let system: ReturnType<typeof load> | undefined;
const key = Buffer.from("kern.memorystatus_vm_pressure_level\0");

export function macPressureLevel(): number | undefined {
  try {
    system ??= load();
    const level = new Int32Array(1);
    const size = new BigUint64Array([BigInt(level.byteLength)]);
    const status = system.symbols.sysctlbyname(key, level, size, null, 0);
    if (status === 0 && size[0] === BigInt(level.byteLength)) return level[0];
  } catch {
    // An unavailable signal cannot establish that the second request fits.
  }
}

/** Only an observed normal level permits overlap. Keep serial admission for ten seconds after a warning. */
export function omlxOverlap(memoryGB: number, read = macPressureLevel, now = () => performance.now()) {
  if (!(memoryGB >= 32 && memoryGB < 48)) return undefined;
  let holdUntil = 0;
  return () => {
    const normal = read() === 1;
    const time = now();
    if (!normal) holdUntil = time + 10_000;
    return normal && time >= holdUntil;
  };
}
