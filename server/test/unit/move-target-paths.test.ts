// The cloud move's Machine end (security review L-2): it hands the Mac's requests only to the local receiver's
// /transfer/ routes. An absolute URL, a //host path or another route in the channel's head is refused, never fetched,
// and only the headers the receiver needs pass through.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Channel } from "../../src/move/channel.ts";
import { newEcdhKey } from "../../src/move/crypto.ts";
import { serveSplice } from "../../src/move/target.ts";
import { keyId } from "../../src/relay/signed.ts";

let splice: ReturnType<typeof Bun.serve>;
let receiver: ReturnType<typeof Bun.serve>;
let internal: ReturnType<typeof Bun.serve>;
let done = false;
let ch: Channel;
const receiverSaw: { url: string; headers: Record<string, string> }[] = [];
const internalSaw: string[] = [];

beforeAll(async () => {
  // A stand-in for the gateway's splice: pairs one mac end and one machine end, copying messages.
  const ends: Record<string, any> = {};
  const held: Record<string, any[]> = { mac: [], machine: [] };
  splice = Bun.serve({
    port: 0,
    fetch(req, srv) {
      const side = new URL(req.url).searchParams.get("side")!;
      return srv.upgrade(req, { data: { side } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws: any) {
        ends[ws.data.side] = ws;
        const other = ws.data.side === "mac" ? "machine" : "mac";
        for (const m of held[other]!.splice(0)) ws.send(m);
      },
      message(ws: any, msg) {
        const other = ends[ws.data.side === "mac" ? "machine" : "mac"];
        if (other) other.send(msg);
        else held[ws.data.side]!.push(msg);
      },
    },
  });
  receiver = Bun.serve({
    port: 0,
    fetch: (r) => {
      receiverSaw.push({ url: r.url, headers: Object.fromEntries(r.headers) });
      return Response.json({ ok: true });
    },
  });
  internal = Bun.serve({ port: 0, fetch: (r) => (internalSaw.push(r.url), Response.json({ secret: "internal-only" })) });
  const transfer = await newEcdhKey();
  const priv = (await crypto.subtle.exportKey("jwk", transfer.privateKey)) as any;
  const moveId = crypto.randomUUID();
  void serveSplice({
    gateway: `http://127.0.0.1:${splice.port}`,
    move: { moveId, code: "right", key: priv, sealTo: transfer.publicJwk },
    receiver: () => `http://127.0.0.1:${receiver.port}`,
    done: () => done,
  });
  ch = await Channel.mac(`ws://127.0.0.1:${splice.port}/v1/move/${moveId}/splice?side=mac`, {
    moveId,
    fingerprint: await keyId(transfer.publicJwk),
  });
});

afterAll(() => {
  done = true;
  ch?.close();
  splice?.stop(true);
  receiver?.stop(true);
  internal?.stop(true);
});

const ask = async (head: Record<string, unknown>) => {
  await ch.send(head);
  const r = await ch.nextWhole();
  return { status: Number(r.head.status), body: new TextDecoder().decode(r.body) };
};

test("SEC L-2: an absolute URL, a //host or \\host path, or a path outside /transfer/ is refused and never fetched", async () => {
  const at = `127.0.0.1:${internal.port}`;
  for (const path of [
    `http://${at}/anything`,
    `//${at}/anything`,
    `/\\${at}/anything`,
    "/",
    "/v1/settings",
    "/transfer/../admin",
    "/transfer/status#x",
    "transfer/status",
    `/transfer/status@${at}`,
  ]) {
    const r = await ask({ method: "GET", path, headers: { authorization: "Bearer right" } });
    expect([path, r.status]).toEqual([path, 400]);
    expect(r.body).not.toContain("internal-only");
  }
  expect(await ask({ method: "DELETE", path: "/transfer/status", headers: {} })).toMatchObject({ status: 400 });
  expect(internalSaw).toEqual([]);
  expect(receiverSaw).toEqual([]);
});

test("the receiver's routes still go through, with only authorization and content-type", async () => {
  const r = await ask({
    method: "GET",
    path: "/transfer/status",
    headers: { authorization: "Bearer right", host: "evil.example", "x-forwarded-for": "1.2.3.4", cookie: "c=1" },
  });
  expect(r.status).toBe(200);
  const put = await ask({ method: "PUT", path: "/transfer/files?area=user", headers: { "content-type": "application/x-tar" } });
  expect(put.status).toBe(200);
  expect(receiverSaw.map((s) => new URL(s.url).pathname + new URL(s.url).search)).toEqual([
    "/transfer/status",
    "/transfer/files?area=user",
  ]);
  expect(receiverSaw[0]!.headers.authorization).toBe("Bearer right");
  expect(receiverSaw[0]!.headers.host).toBe(`127.0.0.1:${receiver.port}`);
  for (const h of ["x-forwarded-for", "cookie"]) expect(receiverSaw[0]!.headers[h]).toBeUndefined();
  expect(receiverSaw[1]!.headers["content-type"]).toBe("application/x-tar");
});
