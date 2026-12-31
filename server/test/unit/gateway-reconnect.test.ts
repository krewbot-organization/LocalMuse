// A connection kept open from before a suspend is dead after the resume: the first send on it fails at once. The
// gateway client sends once more at once on a new connection, and only once.
import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { Gateway } from "../../src/relay/gateway.ts";
import { generateIdentity } from "../../src/relay/signed.ts";

let server: net.Server | undefined;
afterEach(() => void server?.close());

/** A gateway on a raw socket: `answers` requests per connection get 200 (kept alive), later ones a reset. */
async function peer(answers: number) {
  const o = { connections: 0, requests: 0 };
  server = net.createServer((s) => {
    o.connections++;
    let n = 0;
    s.on("data", () => {
      o.requests++;
      if (++n > answers) return s.resetAndDestroy();
      s.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\n{}");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const g = new Gateway({ identity: await generateIdentity(), url: () => url, generation: 1 });
  return { g, o };
}

test("a send on a kept connection the other side dropped lands at once, on a new connection", async () => {
  const { g, o } = await peer(1);
  expect((await g.send("lm-heartbeat")).ok).toBe(true);
  // The kept connection is dead now (as after a suspend): the up report still lands, without waiting for a retry.
  expect(await g.send("lm-devices", { dids: [] })).toEqual({ ok: true, body: {} });
  expect(o.connections).toBe(2);
});

test("a gateway that drops every connection: one more try at once, then 'network' (no loop)", async () => {
  const { g, o } = await peer(0);
  expect(await g.send("lm-devices", { dids: [] })).toEqual({ ok: false, error: "network" });
  expect(o.requests).toBe(2);
});

test("a send that timed out isn't sent again at once", async () => {
  let calls = 0;
  const g = new Gateway({
    identity: await generateIdentity(),
    url: () => "http://gateway.internal",
    generation: 1,
    fetch: (async () => {
      calls++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch,
  });
  expect(await g.send("lm-devices", { dids: [] })).toEqual({ ok: false, error: "network" });
  expect(calls).toBe(1);
});
