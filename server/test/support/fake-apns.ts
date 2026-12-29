// A stand-in for Apple's push service (HTTP/2, like api.push.apple.com): records what arrives. Device
// tokens starting with "dead" are gone (410 Unregistered).
import { createServer, type Http2Server, type ServerHttp2Stream } from "node:http2";

export interface Received {
  path: string;
  topic: string;
  pushType: string;
  jwt: string;
  body: { aps: { event?: string; alert: { title: string; body: string } }; chatId?: string; messageId?: string };
}

/** A stand-in for api.push.apple.com: tokens starting with "dead" are gone (410 Unregistered). */
export class FakeApns {
  received: Received[] = [];
  private server: Http2Server = createServer();
  url = "";

  async start() {
    this.server.on("stream", (stream: ServerHttp2Stream, h) => {
      let text = "";
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => (text += c));
      stream.on("end", () => {
        const path = String(h[":path"]);
        this.received.push({
          path,
          topic: String(h["apns-topic"]),
          pushType: String(h["apns-push-type"]),
          jwt: String(h.authorization).replace(/^bearer /, ""),
          body: JSON.parse(text),
        });
        const gone = path.startsWith("/3/device/dead");
        stream.respond({ ":status": gone ? 410 : 200 });
        stream.end(gone ? JSON.stringify({ reason: "Unregistered" }) : "");
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.url = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  stop() {
    this.server.close();
  }
}
