// The instrumented emulator renders a local document in Android WebView. Only fixed
// editing operations cross this test socket. Browser ownership, frames and RPCs use KrewBot.
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { Tab } from "../../server/src/browser/tab.ts";

export async function renderFixture(page: Tab) {
  let socket: Socket | undefined;
  let seq = 0;
  let frame: ((data: unknown) => void) | undefined;
  const waiting = new Map<number, (s: string) => void>();
  const server = createServer((client) => {
    if (socket) return client.destroy();
    socket = client;
    createInterface({ input: client }).on("line", (line) => {
      const { id, value } = JSON.parse(line);
      waiting.get(id)?.(value);
      waiting.delete(id);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No renderer port");
  const call = (op: string, value = "", x = 0, y = 0) =>
    new Promise<string>((resolve, reject) => {
      if (!socket) return reject(Error("Renderer offline"));
      const id = ++seq;
      const timeout = setTimeout(() => {
        waiting.delete(id);
        reject(Error("Renderer timeout"));
      }, 5000);
      waiting.set(id, (result) => {
        clearTimeout(timeout);
        resolve(result);
      });
      socket.write(JSON.stringify({ id, op, value, x, y }) + "\n");
    });
  async function edit(op: string, value = "", x = 0, y = 0) {
    const result = await call(op, value, x, y);
    if (frame)
      frame({
        data: await call("image"),
        sessionId: 1,
        metadata: { deviceWidth: 800, deviceHeight: 500 },
      });
    return result;
  }
  Object.assign(page, {
    viewport: async () => ({ width: 800, height: 500 }),
    cdp: {
      on: (_: string, cb: typeof frame) => {
        frame = cb;
        return () => {
          frame = undefined;
        };
      },
    },
    send: async () => ({}),
    screenshot: async () => Buffer.from(await call("image"), "base64"),
    title: async () => (socket ? call("title") : "Browser test"),
    watchCopies: async () => {},
    mouse: async (_: string, x: number, y: number) => edit("tap", "", x, y),
    selectWordAt: async (x: number, y: number) =>
      (await edit("word", "", x, y)) === "true",
    selected: async () => false,
    edit: async (op: string) => edit(op),
    copied: async () => (await call("copied")) || undefined,
    typing: async () => (await call("typing")) === "true",
    type: async (text: string) => edit("type", text),
    paste: async (text: string) => edit("type", text),
    wheel: async (dy: number) => edit("wheel", String(dy)),
  });
  return {
    port: address.port,
    close() {
      socket?.destroy();
      server.close();
    },
  };
}
