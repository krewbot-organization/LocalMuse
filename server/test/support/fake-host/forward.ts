// The fake ssh's `-L`: forwards 127.0.0.1:<local> to 127.0.0.1:<remote>.
import { connect, createServer } from "node:net";

const [local, remote] = process.argv.slice(2).map(Number);
createServer((client) => {
  const upstream = connect(remote!, "127.0.0.1");
  client.pipe(upstream);
  upstream.pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
}).listen(local!, "127.0.0.1");
