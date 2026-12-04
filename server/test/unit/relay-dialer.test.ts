// The friend dialer against a relay that terminates its DTLS (localmuse-relay PROTOCOL.md R5): the relay offers
// with the friend's signed fingerprint first and its own after; the dial must fail before the hello (which can
// carry an invite's secret) leaves.
import { expect, test } from "bun:test";
import nodeDataChannel from "node-datachannel";
import { dial } from "../../src/relay/dialer.ts";
import { generateIdentity, sign } from "../../src/relay/signed.ts";

const { PeerConnection } = nodeDataChannel;
const fpLine = (sdp: string) => /a=fingerprint:(\S+ \S+)/.exec(sdp)![1]!;

test("R5: a relay offering its own certificate beside the friend's signed fingerprint never hears the hello", async () => {
  const friend = await generateIdentity();
  const me = await generateIdentity();
  // The friend's real offer: only its fingerprint (what its lm-dtls signs) matters.
  const real = new PeerConnection("B", { iceServers: [] });
  const friendFp = await new Promise<string>((r) => {
    real.onLocalDescription((sdp) => r(fpLine(sdp)));
    real.createDataChannel("rpc");
  });
  const dtls = await sign("lm-dtls", { aid: friend.id, did: me.id, session: "S1", fp: friendFp }, friend);
  const relay = new PeerConnection("M", { iceServers: [] });
  const heard: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open: (ws) => void ws.send(JSON.stringify({ t: "challenge", nonce: "n" })),
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.t === "connect") {
          ws.send(JSON.stringify({ t: "ice", iceServers: [] }));
          relay.onLocalDescription((sdp, type) => {
            const own = /a=fingerprint:[^\r\n]+\r?\n/.exec(sdp)![0];
            const forged = sdp.replace(own, `a=fingerprint:${friendFp}\r\n`).replace(/(a=mid:0\r?\n)/, `$1${own}`);
            ws.send(JSON.stringify({ t: "signal", data: { type, sdp: forged, dtls } }));
          });
          relay.onLocalCandidate((candidate, mid) => ws.send(JSON.stringify({ t: "signal", data: { candidate, mid } })));
          relay.createDataChannel("rpc").onMessage((t) => void heard.push(String(t)));
        } else if (m.t === "signal" && m.data.sdp) relay.setRemoteDescription(m.data.sdp, m.data.type);
        else if (m.t === "signal" && m.data.candidate) relay.addRemoteCandidate(m.data.candidate, m.data.mid ?? "0");
      },
    },
  });
  try {
    await expect(
      dial({
        relayUrl: `http://127.0.0.1:${server.port}`,
        aid: friend.id,
        identity: me,
        credential: { ticket: "T" },
        hello: { role: "friend", secret: "INVITE-SECRET" },
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/not bound/);
    await Bun.sleep(300);
    expect(heard).toEqual([]);
  } finally {
    server.stop(true);
    relay.close();
    real.close();
  }
});
