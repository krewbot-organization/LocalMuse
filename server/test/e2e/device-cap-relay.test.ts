// The device cap on the relay route, end to end (D57, D59): the real relay (localmuse-relay's Bun build, from the
// sibling checkout or RELAY_DIR) with a pass-through in front of the assistant's link that adds a cap to its
// `ready`, as a relay with accounts and attestation on sends it (that relay also wants Apple's attestation from
// each device, which a test can't make). A phone of a kind that's full is refused before its ticket is spent;
// removing the other one frees its place at the relay, which answers the note. Skipped without the relay checkout.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { RelayDevice } from "../support/relay-device.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const haveRelay = existsSync(join(RELAY_DIR, "src/bun.ts"));
const CAP = { mac: 1, mobile: 1 };

let relay: { url: string; stop(): void };
let front: ReturnType<typeof Bun.serve>;
let t: TestServer;

async function until(what: string, f: () => unknown, ms = 15_000) {
  for (const end = Date.now() + ms; !(await f()); await Bun.sleep(50))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}

/** Passes the assistant's link through to `upstream`, adding the cap to `ready`. */
function capFront(upstream: string) {
  type Data = { path: string; up?: WebSocket; early: string[] };
  return Bun.serve<Data>({
    port: 0,
    fetch: (req, srv) => {
      const u = new URL(req.url);
      return srv.upgrade(req, { data: { path: u.pathname + u.search, early: [] } }) ? undefined : new Response("", { status: 400 });
    },
    websocket: {
      open: (ws) => {
        const up = new WebSocket(upstream + ws.data.path);
        ws.data.up = up;
        up.onopen = () => ws.data.early.splice(0).forEach((m) => up.send(m));
        up.onmessage = (e) => {
          const text = String(e.data);
          const m = text.startsWith("{") ? (JSON.parse(text) as { t?: string }) : undefined;
          ws.send(m?.t === "ready" ? JSON.stringify({ ...m, maxDevices: CAP }) : text);
        };
        up.onclose = () => ws.close();
      },
      message: (ws, m) => (ws.data.up?.readyState === WebSocket.OPEN ? ws.data.up.send(String(m)) : void ws.data.early.push(String(m))),
      close: (ws) => ws.data.up?.close(),
    },
  });
}

describe.skipIf(!haveRelay)("the device cap through the relay", () => {
  beforeAll(async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: 1000 });
    front = capFront(relay.url);
    t = await startTestServer();
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: `ws://127.0.0.1:${front.port}` } }, null, 2),
    );
    await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
    front?.stop(true);
    relay?.stop();
  });

  test("a second iPhone is refused before its ticket is spent; once the first is removed, the relay frees its place and it pairs", async () => {
    const { aid, maxDevices } = await t.host.call("relay.status", {});
    expect(maxDevices).toEqual(CAP);
    const first = await RelayDevice.create();
    const a = await first.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), {
      name: "Lee's iPhone",
      platform: "iphone",
    });
    a.close();

    const ipad = await RelayDevice.create();
    const qr = await t.app.services.relayGate.issueTicket();
    const before = (await t.host.call("devices.list", {})).devices.length;
    const refused = ipad.connect(relay.url, aid, qr, { name: "Lee's iPad", platform: "iphone" });
    await expect(refused).rejects.toMatchObject({ code: "too_many_devices", refused: { maxDevices: CAP } });
    expect((await t.host.call("devices.list", {})).devices.length).toBe(before);
    // The ticket wasn't spent: a Mac pairs with it.
    const mac = await (await RelayDevice.create()).connect(relay.url, aid, qr, { name: "Work Mac", platform: "mac" });
    mac.close();

    await t.host.call("devices.remove", { deviceId: a.deviceId });
    // The relay answered the note (`forgotten` with the did): nothing left to tell it.
    await until("the relay to answer the note", () => t.app.services.devices.pendingForgets().length === 0);
    const b = await ipad.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), { name: "Lee's iPad", platform: "iphone" });
    expect((await t.host.call("devices.list", {})).devices.find((d) => d.id === b.deviceId)?.platform).toBe("iphone");
    b.close();
  }, 90_000);
});
