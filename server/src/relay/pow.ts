// The client's side of the relay's proof of work for code emails (localmuse-relay PROTOCOL.md "Proof of
// work"): find a nonce such that SHA-256("<challenge>:<email>:<nonce>") starts with `bits` zero bits. The
// work runs in short slices that yield to the event loop between them, so a slow solve (up to 2^bits hashes)
// never stalls the server's other connections.
import { createHash } from "node:crypto";

/** The most bits a relay may ask for: a client refuses more (PROTOCOL.md). */
export const POW_MAX_BITS = 32;
/** Hashes per slice before yielding to the event loop. */
const SLICE = 20_000;

/** How many zero bits `bytes` starts with (most significant bit of the first byte first). */
export function leadingZeroBits(bytes: Uint8Array): number {
  let n = 0;
  for (const b of bytes) {
    if (b === 0) {
      n += 8;
      continue;
    }
    return n + Math.clz32(b) - 24;
  }
  return n;
}

/** The work's hash: SHA-256 of UTF-8 "<challenge>:<email>:<nonce>". */
export function powHash(challenge: string, email: string, nonce: string): Uint8Array {
  return createHash("sha256").update(`${challenge}:${email}:${nonce}`, "utf8").digest();
}

/** The bits a challenge asks for ("<iat>.<bits>.<mac>"); clients read only that. */
export function challengeBits(challenge: string): number {
  return Number(challenge.split(".")[1]);
}

/**
 * Finds a nonce (a counter in base 36) for `challenge` and `email` (as sent: trimmed and lower-cased) with
 * `bits` leading zero bits. Throws past POW_MAX_BITS, or when `signal` aborts.
 */
export async function solvePow(challenge: string, email: string, bits: number, signal?: AbortSignal): Promise<string> {
  if (!Number.isInteger(bits) || bits < 0 || bits > POW_MAX_BITS) throw new Error(`The relay asked for ${bits} bits of work`);
  for (let i = 0; ;) {
    for (const end = i + SLICE; i < end; i++) {
      const nonce = i.toString(36);
      if (leadingZeroBits(powHash(challenge, email, nonce)) >= bits) return nonce;
    }
    signal?.throwIfAborted();
    await new Promise<void>((r) => setImmediate(r));
  }
}
