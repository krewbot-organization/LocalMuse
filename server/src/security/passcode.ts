// The passcode (design §17, decisions of 2026-11-08): one 4-digit code per server, stored as a slow hash
// and checked here. It unlocks the apps (with Face ID / Touch ID as the apps' shortcut) and is required for
// critical actions. Wrong tries are counted across all devices: after 5, each further miss means a wait
// (1, 5, 15, then 60 minutes). Every miss is reported. Reset only on the host (`krewbot passcode reset`).
// `version` goes up whenever the passcode is set, changed, turned off or reset (decision of 2026-11-12,
// "offline app lock"): the apps keep their own slow hash of it to unlock offline, and a copy made for an
// older version is stale.
import { RpcError } from "../core/errors.ts";
import { serial } from "../core/serial.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { ErrorCodes } from "../protocol/methods.ts";

export const PASSCODE = /^\d{4}$/;
const FREE_TRIES = 5;
const WAITS_MIN = [1, 5, 15, 60];

export interface PasscodeStatus {
  set: boolean;
  version: number;
  failures: number;
  lockedUntil?: number;
}

export class Passcode {
  private misses = new Set<(m: { failures: number; lockedUntil?: number; device: string }) => void>();
  private changes = new Set<() => void>();

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  get isSet(): boolean {
    return !!kvGet(this.db, "passcode.hash");
  }

  status(): PasscodeStatus {
    const lockedUntil = Number(kvGet(this.db, "passcode.lockedUntil") ?? 0);
    return {
      set: this.isSet,
      version: this.version,
      failures: Number(kvGet(this.db, "passcode.failures") ?? 0),
      ...(lockedUntil > this.now() ? { lockedUntil } : {}),
    };
  }

  get version(): number {
    return Number(kvGet(this.db, "passcode.version") ?? 0);
  }

  /** Sets the code. When one is set already, `current` must match it. */
  async set(code: string, current: string | undefined, device: string): Promise<void> {
    if (!PASSCODE.test(code)) throw RpcError.invalidParams("The passcode is 4 digits");
    if (this.isSet) await this.verify(current, device);
    kvSet(this.db, "passcode.hash", await Bun.password.hash(code, { algorithm: "argon2id" }));
    this.clearFailures();
    this.changed();
  }

  /** Turns the passcode off (needs the current one). */
  async clear(current: string | undefined, device: string): Promise<void> {
    await this.verify(current, device);
    this.db.query("DELETE FROM kv WHERE key = 'passcode.hash'").run();
    this.clearFailures();
    this.changed();
  }

  /** On the host only: forgets the passcode, so a new one can be set. */
  reset(): void {
    this.db.query("DELETE FROM kv WHERE key = 'passcode.hash'").run();
    this.clearFailures();
    this.changed();
  }

  /**
   * Throws unless `code` is the passcode; counts misses and enforces the waits. `guest` (a hosted assistant's guest
   * device, audit 38): its misses and waits are its own, so they never lock the owner's devices out.
   */
  async verify(code: string | undefined, device: string, guest?: string): Promise<void> {
    // One check at a time per lock: tries sent together each see the misses before them, and the wait after them.
    return serial(`passcode${guest ? `:${guest}` : ""}`, () => this.check(code, device, guest));
  }

  private async check(code: string | undefined, device: string, guest?: string): Promise<void> {
    const hash = kvGet(this.db, "passcode.hash");
    if (!hash)
      throw new RpcError(ErrorCodes.PasscodeNotSet, "Set a passcode in Settings first: it protects changes made from your other devices.");
    if (code === undefined) throw new RpcError(ErrorCodes.PasscodeRequired, "This needs your passcode");
    const of = guest ? `:${guest}` : "";
    const lockedUntil = Number(kvGet(this.db, `passcode.lockedUntil${of}`) ?? 0);
    if (lockedUntil > this.now()) throw locked(lockedUntil, this.now());
    if (PASSCODE.test(code) && (await Bun.password.verify(code, hash))) {
      if (guest) this.db.query("DELETE FROM kv WHERE key IN (?, ?)").run(`passcode.failures${of}`, `passcode.lockedUntil${of}`);
      else this.clearFailures();
      return;
    }
    const failures = Number(kvGet(this.db, `passcode.failures${of}`) ?? 0) + 1;
    kvSet(this.db, `passcode.failures${of}`, String(failures));
    let until: number | undefined;
    if (failures >= FREE_TRIES) {
      until = this.now() + WAITS_MIN[Math.min(failures - FREE_TRIES, WAITS_MIN.length - 1)]! * 60_000;
      kvSet(this.db, `passcode.lockedUntil${of}`, String(until));
    }
    for (const l of this.misses) l({ failures, lockedUntil: until, device });
    if (until) throw locked(until, this.now());
    throw new RpcError(
      ErrorCodes.PasscodeWrong,
      `Wrong passcode (${FREE_TRIES - failures} ${FREE_TRIES - failures === 1 ? "try" : "tries"} before a wait)`,
      { failures },
    );
  }

  onMiss(l: (m: { failures: number; lockedUntil?: number; device: string }) => void): void {
    this.misses.add(l);
  }

  /** After the passcode is set, changed, turned off or reset. */
  onChange(l: () => void): void {
    this.changes.add(l);
  }

  private changed() {
    kvSet(this.db, "passcode.version", String(this.version + 1));
    for (const l of this.changes) l();
  }

  private clearFailures() {
    this.db.query("DELETE FROM kv WHERE key LIKE 'passcode.failures%' OR key LIKE 'passcode.lockedUntil%'").run();
  }
}

function locked(until: number, now: number): RpcError {
  const min = Math.max(1, Math.ceil((until - now) / 60_000));
  return new RpcError(ErrorCodes.PasscodeLocked, `Too many wrong tries: try again in ${min} minute${min === 1 ? "" : "s"}`, {
    retryAt: until,
  });
}
