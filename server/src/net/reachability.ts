// How devices reach this server (design §4, structure review S11). The default listens on the home network
// and the server's own Tailscale node, lists those addresses (names first) in pairing links, and lets a
// device pair with a one-time code. A server behind a gateway would listen only for its gateway, list no
// addresses of its own, and take no pairing codes: the gateway signs devices in.
import type { TailscaleControl } from "../tailscale/tailscale.ts";

export interface Reachability {
  /** Whether a device can pair here with a one-time code (QR or link). */
  readonly pairing: boolean;
  /** Opens the device listeners and anything they need (a Tailscale node). */
  start(): void;
  /** Where devices connect, best first: listed in pairing links and server info. */
  addresses(): string[];
  /** The server's Tailscale node, for server info and the agent's tools (one that's off when there's none). */
  readonly tailscale: TailscaleControl;
  stop(): Promise<void>;
}
