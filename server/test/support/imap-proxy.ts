// An IMAP server between KrewBot and GreenMail: it counts connections, answers late, gives folders the flags GreenMail
// doesn't (Trash, All Mail, one that can't be opened), and makes chosen folders fail or hang.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect, createServer, type TLSSocket } from "node:tls";

const TLS = join(import.meta.dir, "..", "fixtures", "mail-tls");

export class ImapProxy {
  /** Folder name → the flag its LIST line gets ("\\Trash"). */
  readonly flags = new Map<string, string>();
  readonly failing = new Set<string>();
  readonly hanging = new Set<string>();
  /** What's asked for that is refused ("BODY.PEEK[1]"), and everything the client sent. */
  refused?: string;
  readonly sent: string[] = [];
  /** What happens to a connection made while another is open. */
  second?: "refuse" | "hang";
  /** Milliseconds each thing the client sends takes to arrive. */
  delay = 0;
  open = 0;
  peak = 0;
  total = 0;
  /** The folders opened, in order. */
  readonly opened: string[] = [];
  /** The LIST commands sent. */
  lists = 0;
  port = 0;
  private readonly sockets = new Set<TLSSocket>();
  private readonly server;

  constructor(target: number) {
    const pem = (f: string) => readFileSync(join(TLS, f));
    this.server = createServer({ cert: pem("cert.pem"), key: pem("key.pem") }, (client) => {
      this.total++;
      this.peak = Math.max(this.peak, ++this.open);
      const extra = this.open > 1 ? this.second : undefined;
      if (extra) {
        this.sockets.add(client);
        client.on("error", () => {});
        client.on("close", () => (this.open--, this.sockets.delete(client)));
        if (extra === "refuse") client.end("* BYE Too many connections\r\n");
        return;
      }
      const server = connect({ host: "127.0.0.1", port: target, ca: pem("ca.pem") });
      for (const s of [client, server]) {
        this.sockets.add(s);
        s.setNoDelay(true);
        s.on("error", () => {});
        s.on("close", () => (this.sockets.delete(s), client.destroy(), server.destroy()));
      }
      client.on("close", () => this.open--);
      let hung = false;
      lines(client, (line) => {
        const [, tag, box] = line.match(/^(\S+) (?:SELECT|EXAMINE) "?(.+?)"?\r\n$/i) ?? [];
        if (box) this.opened.push(box);
        if (/^\S+ LIST /i.test(line)) this.lists++;
        this.sent.push(line);
        if (this.refused && line.includes(this.refused)) {
          client.write(`${line.split(" ")[0]} NO not now\r\n`);
          return;
        }
        hung ||= !!box && this.hanging.has(box);
        if (hung) return;
        setTimeout(() => {
          if (box && this.failing.has(box)) client.write(`${tag} NO this folder is broken\r\n`);
          else server.write(line, "latin1");
        }, this.delay);
      });
      lines(server, (line) => client.write(this.answer(line), "latin1"));
    });
  }

  private answer(line: string): string {
    if (/^\* CAPABILITY /.test(line)) return line.replace("\r\n", " SPECIAL-USE\r\n");
    const m = line.match(/^(\* LIST \()([^)]*)(\) "[^"]*" "?)(.+?)("?\r\n)$/);
    const flag = m && this.flags.get(m[4]!);
    return m && flag ? `${m[1]}${[m[2], flag].filter(Boolean).join(" ")}${m[3]}${m[4]}${m[5]}` : line;
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
    return this;
  }

  reset(): void {
    this.failing.clear();
    this.hanging.clear();
    this.second = this.refused = undefined;
    this.sent.length = 0;
    this.delay = this.peak = this.total = this.lists = this.opened.length = 0;
  }

  stop(): void {
    for (const s of this.sockets) s.destroy();
    this.server.close();
  }
}

function lines(socket: TLSSocket, each: (line: string) => void): void {
  let buf = "";
  socket.on("data", (d: Buffer) => {
    buf += d.toString("latin1");
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      each(buf.slice(0, i + 1));
      buf = buf.slice(i + 1);
    }
  });
}
