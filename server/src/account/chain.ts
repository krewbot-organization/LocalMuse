// The approval chain (the cloud's apple-sign-in-spec.md §4, D180, D183): `lm-approve` {oh, did, name, platform, by,
// iat, jti} signed by device `by` says "device `did` is approved on account `oh`". A device's chain runs from a link
// signed by the account's root (its first device) down to the one naming it. No server can forge one.
import { SignedError, verify } from "../relay/signed.ts";

export const MAX_CHAIN_LINKS = 16;

export interface ChainCheck {
  oh: string;
  /** The account's root (its first device's key ID); none yet (hosted, before its first device). */
  root?: string;
  /** D195: a second root, the device the Apple fallback admitted while the policy still names the old one. */
  otherRoot?: string;
  /** The device the chain is for. */
  did: string;
  /** When `did` was removed from this account (seconds), if it was. */
  removedAt: (did: string) => number | undefined;
  /** Hosted only (D183): the policy's admin key ID, whose lm-approve may start a chain. */
  adminKey?: string;
  /** D237: a removed signer voids the chain whatever its link's iat (the tokenless join, D202). */
  strict?: boolean;
  nowSeconds: number;
}

/**
 * Whether `chain` approves `want.did` on `want.oh`: every link verifies and is signed by the key it names (`by`),
 * the first by the root (or, hosted, the admin key), each next by the device the one before approved, all for
 * the same account, the last naming the device, and no signer removed at or before its link's iat (`strict`: removed
 * at all, D237). The root itself needs no link (an empty chain). D238: a removed device counts only when its last
 * link approved it again after its removal; a removed root, never (it needs an approval).
 */
export async function chainApproves(chain: unknown, want: ChainCheck): Promise<boolean> {
  const isRoot = (k: string) => k === want.root || (!!want.otherRoot && k === want.otherRoot);
  const didRemoved = want.removedAt(want.did);
  if (isRoot(want.did) && Array.isArray(chain) && chain.length === 0) return didRemoved === undefined;
  if (!Array.isArray(chain) || chain.length === 0 || chain.length > MAX_CHAIN_LINKS) return false;
  let approved: string | undefined;
  let lastIat = 0;
  for (const [i, link] of chain.entries()) {
    let claims: Record<string, unknown>;
    let signer: string;
    try {
      ({ claims, keyId: signer } = await verify("lm-approve", link, { now: want.nowSeconds }));
    } catch (err) {
      if (err instanceof SignedError) return false;
      throw err;
    }
    const { oh, did, by, iat } = claims;
    if (by !== signer || oh !== want.oh || typeof did !== "string" || typeof iat !== "number") return false;
    const first = isRoot(signer) || (!!want.adminKey && signer === want.adminKey);
    if (i === 0 ? !first : signer !== approved) return false;
    const removed = want.removedAt(signer);
    if (removed !== undefined && (want.strict || removed <= iat)) return false;
    approved = did;
    lastIat = iat;
  }
  return approved === want.did && (didRemoved === undefined || lastIat > didRemoved);
}
