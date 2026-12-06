// Waiting for something to become true, for tests: never a fixed sleep that hopes it happened by then.

/** Polls `f` until it returns something other than undefined/false, or fails after `timeoutMs`. */
export async function until<T>(
  what: string,
  f: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** Fails if `f` ever returns true during the next `ms` (for "this must not happen" checks). */
export async function stays(what: string, f: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) throw new Error(`unexpectedly ${what}`);
    await Bun.sleep(20);
  }
}
