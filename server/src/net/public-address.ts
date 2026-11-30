import { isIP } from "node:net";

/**
 * An address on the public internet: what the server may fetch third-party content from. Everything else
 * is refused: private, loopback, link-local (and so cloud metadata at 169.254.169.254), CGNAT (and so
 * Tailscale), unique-local IPv6 (and so Fly's 6PN, fdaa::/16), multicast, reserved and documentation
 * ranges, and IPv6 forms that carry an IPv4 address (mapped, NAT64, 6to4, Teredo) unless it is public.
 */
export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isPublicV4(v4(address));
  if (kind === 6) return isPublicV6(address);
  return false;
}

function v4(address: string): number {
  return address.split(".").reduce((n, p) => n * 256 + Number(p), 0);
}

const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT (Tailscale)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

function isPublicV4(n: number): boolean {
  return !V4_BLOCKED.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4(base) / 2 ** (32 - bits)));
}

/** The 128-bit value of an IPv6 address (no zone), or undefined. */
function v6(address: string): bigint | undefined {
  if (address.includes("%")) return undefined;
  let text = address;
  const tail: number[] = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    if (isIP(dotted[2]!) !== 4) return undefined;
    const n = v4(dotted[2]!);
    tail.push(Math.floor(n / 65536), n % 65536);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (s: string) => (s === "" ? [] : s.split(":").map((h) => (/^[0-9a-f]{1,4}$/i.test(h) ? parseInt(h, 16) : NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const fill = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return undefined;
  const groups = [...head, ...Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest, ...tail];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) return undefined;
  return groups.reduce((n, g) => (n << 16n) | BigInt(g), 0n);
}

function inV6(n: bigint, prefix: string, bits: number): boolean {
  const base = v6(prefix)!;
  const shift = BigInt(128 - bits);
  return n >> shift === base >> shift;
}

function isPublicV6(address: string): boolean {
  const n = v6(address);
  if (n === undefined) return false;
  const embeddedV4 = Number(n & 0xffffffffn);
  // IPv4-mapped and NAT64: as public as the IPv4 address they carry.
  if (inV6(n, "::ffff:0:0", 96) || inV6(n, "64:ff9b::", 96)) return isPublicV4(embeddedV4);
  // Only global unicast (2000::/3); this excludes ::, ::1, fc00::/7 (with fdaa::/16), fe80::/10, ff00::/8.
  if (!inV6(n, "2000::", 3)) return false;
  return !(
    inV6(n, "2001::", 32) || // Teredo
    inV6(n, "2001:10::", 28) || // ORCHID
    inV6(n, "2001:db8::", 32) || // documentation
    inV6(n, "2002::", 16) // 6to4
  );
}
