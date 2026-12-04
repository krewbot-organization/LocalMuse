// The hosted Machine's size (the cloud's D233), as the Machine itself knows it, so every device sees the plan it runs
// on (D235): a guest's account doesn't list the assistant, so its server tells it. The cloud's machines say their
// memory in FLY_VM_MEMORY_MB; the CPU count stands in when that's missing.
import { cpus } from "node:os";

export type MachineSize = "base" | "plus" | "pro";

/** D233: Base shared-cpu-2x 2 GB, Plus 4x 4 GB, Pro 8x 8 GB. */
const SIZES: { size: MachineSize; cpus: number; memoryMb: number }[] = [
  { size: "base", cpus: 2, memoryMb: 2048 },
  { size: "plus", cpus: 4, memoryMb: 4096 },
  { size: "pro", cpus: 8, memoryMb: 8192 },
];

/** The nearest size by memory; by an exact CPU count without it; undefined when neither says (never guessed Base). */
export function machineSize(env: Record<string, string | undefined> = process.env, cpuCount = cpus().length): MachineSize | undefined {
  const mb = Number(env.FLY_VM_MEMORY_MB);
  if (Number.isFinite(mb) && mb > 0) {
    return SIZES.reduce((a, b) => (Math.abs(b.memoryMb - mb) < Math.abs(a.memoryMb - mb) ? b : a)).size;
  }
  return SIZES.find((s) => s.cpus === cpuCount)?.size;
}
