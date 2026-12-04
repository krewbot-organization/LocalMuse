// Quotas the agent should see coming (cloud D229): it's told at 80% and again at 95% of each one the server can
// measure, so it tells the person before anything fails, and it can read them all at any time (resource_status).
// Quotas known only when hit (a provider's usage or credit limit, the free models' limit) are said in the chat at
// once, in our words with what to do (model-limits L1–L5, D148); there's nothing to measure ahead for them.
import { existsSync, readFileSync, statSync, statfsSync } from "node:fs";
import type { MaxDevices } from "../protocol/models.ts";

export interface Usage {
  key: "storage" | "volume" | "scratch" | "memory" | "hours" | "macs" | "mobiles";
  label: string;
  used: number;
  limit: number;
  /** Bytes, a count (devices), or hours (the month's running hours). */
  unit: "bytes" | "count" | "hours";
  /** What the agent can do about it, said with a warning. */
  advice: string;
}

/**
 * D235: what a quota the plan sets (storage, memory, running hours) adds to its warning. Only the account's owner can
 * change the plan (a guest sees the tier).
 */
const BIGGER_PLAN =
  "a bigger plan (Plus or Pro) has more: the account's owner can change it in the KrewBot app, Settings → Plan, and it applies at the next sleep or at once with Apply now";

/** The two warning levels (fractions of the limit). */
export const LEVELS = [0.8, 0.95] as const;
/** A level warns again only after use has gone this far back below it (no repeats from small swings). */
const REARM = 0.05;
/** Memory warns only when it's stayed over a level this many checks in a row (a minute apart): sustained use. */
const MEMORY_CHECKS = 3;

export interface QuotaDeps {
  /** Hosted (KrewBot's cloud): the disks and memory are the plan's. Elsewhere they're the person's own machine's, not
   * a KrewBot limit, so only the devices are watched. */
  hosted: () => boolean;
  /** The volume (the server's private state; on a Mac, its disk). */
  volume: string;
  /** The person's storage folder (hosted, D227), when it's mounted. */
  storage: () => string | undefined;
  /** The scratch disk (/tmp); left out when it's the volume's disk. */
  scratch?: string;
  /** Linux's memory figures; undefined elsewhere (a Mac's "free" memory says little). */
  memory?: () => { total: number; available: number } | undefined;
  /**
   * Hosted: this month's running hours and the month's budget (D33, D82; the tier's, D233), as the gateway last told
   * them (D235); undefined until it has.
   */
  hours?: () => { used: number; budget: number } | undefined;
  /** The relay's device cap and what counts against it; undefined: no cap. */
  devices?: () => { cap: MaxDevices; use: MaxDevices } | undefined;
  /** For the tests. */
  statfs?: (path: string) => { total: number; free: number };
}

/** Linux: /proc/meminfo's total and available memory, bytes. */
export function procMemory(): { total: number; available: number } | undefined {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const kb = (k: string) => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1]);
    const total = kb("MemTotal") * 1024;
    const available = kb("MemAvailable") * 1024;
    return total > 0 && available >= 0 ? { total, available } : undefined;
  } catch {
    return undefined;
  }
}

function realStatfs(path: string): { total: number; free: number } {
  const s = statfsSync(path);
  return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
}

/** The scratch disk when it's a disk of its own (hosted: Fly's root disk), else undefined. */
export function scratchDir(volume: string, tmp = "/tmp"): string | undefined {
  try {
    return existsSync(tmp) && statSync(tmp).dev !== statSync(volume).dev ? tmp : undefined;
  } catch {
    return undefined;
  }
}

export class Quotas {
  private timer?: ReturnType<typeof setInterval>;
  /** Per quota: the highest level already told (index into LEVELS, -1: none). */
  private told = new Map<Usage["key"], number>();
  /** Memory: checks in a row at each level. */
  private memoryRun = 0;
  private notes: string[] = [];
  private readonly statfs: (path: string) => { total: number; free: number };

  constructor(private readonly d: QuotaDeps) {
    this.statfs = d.statfs ?? realStatfs;
  }

  /** Checks every minute. */
  start(): void {
    this.timer = setInterval(() => this.check(), 60_000);
    this.timer.unref?.();
    this.check();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Every quota measured now. */
  measure(): Usage[] {
    const out: Usage[] = [];
    const disk = (key: Usage["key"], label: string, path: string, advice: string) => {
      try {
        const s = this.statfs(path);
        if (s.total > 0) out.push({ key, label, used: s.total - s.free, limit: s.total, unit: "bytes", advice });
      } catch {
        // Not there right now (an unmounted folder): nothing to say about it.
      }
    };
    const hosted = this.d.hosted();
    const storage = hosted ? this.d.storage() : undefined;
    if (storage)
      disk(
        "storage",
        `Storage folder (${storage}, the plan's limit)`,
        storage,
        `suggest large files to delete (deleting frees space at once) and ask before deleting any; ${BIGGER_PLAN}`,
      );
    if (hosted)
      disk(
        "volume",
        "Assistant's disk (memory, workspace, settings)",
        this.d.volume,
        "move large files to the storage folder if there is one, or suggest what to delete and ask first",
      );
    if (hosted && this.d.scratch)
      disk(
        "scratch",
        `Scratch disk (${this.d.scratch}, emptied on restart)`,
        this.d.scratch,
        "delete temporary files you made there; work on large files in the storage folder instead",
      );
    const mem = hosted ? this.d.memory?.() : undefined;
    if (mem)
      out.push({
        key: "memory",
        label: "Memory",
        used: mem.total - mem.available,
        limit: mem.total,
        unit: "bytes",
        advice: `stop or avoid heavy jobs (check free memory and file sizes before one); ${BIGGER_PLAN}`,
      });
    const hours = hosted ? this.d.hours?.() : undefined;
    if (hours && hours.budget > 0)
      out.push({
        key: "hours",
        label: "Running hours this month (resets on the 1st, UTC)",
        used: hours.used,
        limit: hours.budget,
        unit: "hours",
        advice: `past them the check-ins stop and tasks run at most hourly; at 120% nothing wakes you, not even the user, until the 1st (UTC); running less (fewer or rarer tasks) saves hours; ${BIGGER_PLAN}`,
      });
    const dev = this.d.devices?.();
    if (dev) {
      if (dev.cap.mac > 0)
        out.push({
          key: "macs",
          label: "Paired Macs",
          used: dev.use.mac,
          limit: dev.cap.mac,
          unit: "count",
          advice: "a new Mac needs one removed first (Settings → Devices)",
        });
      if (dev.cap.mobile > 0)
        out.push({
          key: "mobiles",
          label: "Paired iPhones and iPads",
          used: dev.use.mobile,
          limit: dev.cap.mobile,
          unit: "count",
          advice: "a new iPhone or iPad needs one removed first (Settings → Devices)",
        });
    }
    return out;
  }

  /** Measures, and queues a note for each quota that has crossed a level it hadn't told yet. */
  check(): void {
    const usages = this.measure();
    const memory = usages.find((u) => u.key === "memory");
    if (!memory || memory.used / memory.limit < LEVELS[0]) this.memoryRun = 0;
    else this.memoryRun++;
    for (const u of usages) {
      const f = u.used / u.limit;
      let level = -1;
      LEVELS.forEach((l, i) => f >= l && (level = i));
      const told = this.told.get(u.key) ?? -1;
      if (level > told) {
        if (u.key === "memory" && this.memoryRun < MEMORY_CHECKS) continue;
        this.told.set(u.key, level);
        this.notes.push(`${u.label}: ${pct(f)} used (${amount(u)}). What to do: ${u.advice}. Tell the user now, before anything fails.`);
      } else if (told >= 0 && f < LEVELS[told]! - REARM) {
        // Back down: the level can warn again.
        let keep = -1;
        LEVELS.forEach((l, i) => f >= l - REARM && (keep = i));
        this.told.set(u.key, keep);
      }
    }
  }

  /** The warnings not yet given to the agent (each once, in the next turn of any chat). */
  takeAgentNotes(): string[] {
    const n = this.notes;
    this.notes = [];
    return n;
  }

  /** Every quota, for resource_status. */
  status(): string {
    const lines = this.measure().map((u) => `- ${u.label}: ${amount(u)} (${pct(u.used / u.limit)})`);
    return lines.length ? lines.join("\n") : "Nothing measurable here.";
  }
}

function pct(f: number): string {
  return `${Math.round(f * 100)}%`;
}

function amount(u: Usage): string {
  if (u.unit === "hours") return `${hoursText(u.used)} of ${hoursText(u.limit)} hours`;
  return u.unit === "count" ? `${u.used} of ${u.limit}` : `${bytes(u.used)} of ${bytes(u.limit)}`;
}

function hoursText(h: number): string {
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
}

function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}
