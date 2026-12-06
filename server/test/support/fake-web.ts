// A fake of the public web for the logo cache: hostnames resolve to the addresses given (a public
// address by default), and requests are answered by a handler instead of the network.
// The cache connects to the address it checked and names the host in the Host header; the handler sees
// the URL as it was meant (https://<host>/<path>), and each request is recorded.
import type { Resolver } from "../../src/apps/logos.ts";

export const PUBLIC_IP = "93.184.215.14";

export interface FakeWeb {
  fetch: typeof fetch;
  resolve: Resolver;
  /** The URLs asked for, as meant, and the address each went to. */
  requests: Array<{ url: string; address: string }>;
}

export function fakeWeb(handler: (url: URL, req: Request) => Response | Promise<Response>, hosts: Record<string, string[]> = {}): FakeWeb {
  const requests: FakeWeb["requests"] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const pinned = new URL(req.url);
    const host = req.headers.get("host") ?? pinned.host;
    const url = new URL(`${pinned.protocol}//${host}${pinned.pathname}${pinned.search}`);
    requests.push({ url: url.href, address: pinned.hostname });
    return handler(url, req);
  }) as typeof fetch;
  return { fetch: fetchFn, resolve: async (host) => hosts[host] ?? [PUBLIC_IP], requests };
}
