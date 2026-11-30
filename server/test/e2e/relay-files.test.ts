// Files through the relay (design §3, server/src/relay/files.ts): a simulated phone paired through the real
// relay uploads and downloads attachments and Library files on file channels of its own, with the HTTP
// routes' limits, errors and types. Skipped when the relay checkout isn't there (as relay-e2e.test.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { RelayDevice, type Connected } from "../support/relay-device.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const RELAY_URL = process.env.RELAY_URL;
const haveRelay = !!RELAY_URL || existsSync(join(RELAY_DIR, "src/bun.ts"));

let relay: { url: string; stop(): void };
let t: TestServer;
let phone: Connected;

describe.skipIf(!haveRelay)("files through the relay", () => {
  beforeAll(async () => {
    if (RELAY_URL) relay = { url: RELAY_URL, stop() {} };
    else {
      const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
      const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
      relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: 1000 });
    }
    t = await startTestServer();
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
    for (const end = Date.now() + 15_000; (await t.host.call("relay.status", {})).link !== "ready"; await Bun.sleep(50))
      if (Date.now() > end) throw new Error("the server didn't link to the relay");
    const { aid } = await t.host.call("relay.status", {});
    const device = await RelayDevice.create();
    phone = await device.connect(relay.url, aid, await t.app.services.relayGate.issueTicket());
  }, 30_000);
  afterAll(async () => {
    phone?.close();
    await t?.stop();
    relay?.stop();
  });

  test("an upload over the channel is an attachment like one over HTTP, and comes back byte for byte", async () => {
    // Several MB: many chunks, and more than the backpressure's high-water mark in flight.
    const photo = new Uint8Array(randomBytes(6 * 1024 * 1024 + 123));
    const up = await phone.upload(photo, "Beach day.jpg", "image/jpeg; charset=binary");
    if (!("ok" in up)) throw new Error(up.error);
    expect(up.attachment).toMatchObject({ name: "Beach day.jpg", mime: "image/jpeg", size: photo.length, kind: "image" });
    // Stored as over HTTP: the same file, the device that sent it.
    const s = t.app.services;
    expect(new Uint8Array(readFileSync(s.attachments.filePath(up.attachment.id)))).toEqual(photo);
    const row = s.db.query("SELECT device_id FROM attachments WHERE id = ?").get(up.attachment.id) as { device_id: string };
    expect(row.device_id).toBe(phone.deviceId);

    // Back down, as an attachment and as a Library item, two at once on their own channels.
    const [att, lib] = await Promise.all([
      phone.download("attachment", up.attachment.id),
      phone.download("library", `att:${up.attachment.id}`),
    ]);
    if (!("ok" in att) || !("ok" in lib)) throw new Error("download failed");
    expect(att).toMatchObject({ size: photo.length, mime: "image/jpeg", name: "Beach day.jpg" });
    expect(att.data).toEqual(photo);
    expect(lib.data).toEqual(photo);

    // A message with it goes through the RPC as usual.
    t.fake.enqueue({ text: "Nice photo." });
    const { chat } = await phone.client.call("chats.create", { title: "Photos" });
    const { message } = await phone.client.call("messages.send", { chatId: chat.id, text: "look", attachmentIds: [up.attachment.id] });
    expect(message.parts.some((p) => p.type === "attachment" && p.attachmentId === up.attachment.id)).toBe(true);
  }, 60_000);

  test("a Library file from the workspace downloads with its name and type", async () => {
    const dir = join(t.app.services.paths.workspace, "reports");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "q3 summary.md"), "# Q3\nnumbers");
    const r = await phone.download("library", "ws:reports/q3 summary.md");
    if (!("ok" in r)) throw new Error(r.error);
    expect(r).toMatchObject({ name: "q3 summary.md", mime: "text/markdown", size: 12 });
    expect(Buffer.from(r.data).toString()).toBe("# Q3\nnumbers");
  });

  test("the HTTP routes' limits and errors, with their statuses", async () => {
    // Over 25 MB is refused before a byte is sent; an empty file, as over HTTP.
    expect(await phone.upload(new Uint8Array(1), "big.bin", "application/octet-stream", 25 * 1024 * 1024 + 1)).toEqual({
      error: "Attachments are limited to 25 MB",
      status: 413,
    });
    expect(await phone.upload(new Uint8Array(), "empty.txt", "text/plain")).toEqual({ error: "The file is empty", status: 400 });
    // More bytes than it said.
    expect(await phone.upload(new Uint8Array(10), "liar.txt", "text/plain", 5)).toMatchObject({ status: 400 });
    expect(await phone.download("attachment", "nope")).toEqual({ error: "Attachment not found", status: 404 });
    // Nothing outside the workspace, nor hidden files, as GET /library.
    writeFileSync(join(t.dirs.userDir, "secret.txt"), "no");
    expect(await phone.download("library", "ws:../secret.txt")).toEqual({ error: "Library item not found", status: 404 });
    expect(await phone.download("library", "ws:.env")).toMatchObject({ status: 404 });
  }, 30_000);

  test("only file channels are served; and the RPC carries on beside them", async () => {
    await expect(phone.openChannel("other").then((dc) => new Promise((r) => dc.onClosed(() => r("closed"))))).resolves.toBe("closed");
    expect((await phone.client.call("chats.list", {})).chats.length).toBeGreaterThan(0);
  }, 30_000);

  test("at most four transfers at once on a session; the fifth is told so", async () => {
    const held = await Promise.all([1, 2, 3, 4].map(() => phone.openChannel("file")));
    const fifth = await phone.openChannel("file");
    const said = await new Promise<string>((r) => fifth.onMessage((m) => r(String(m))));
    expect(JSON.parse(said)).toEqual({ error: "Too many transfers at once", status: 429 });
    fifth.close();
    for (const dc of held) dc.close();
    // Once they're closed, there's room again.
    for (const end = Date.now() + 5000; ; await Bun.sleep(50)) {
      const r = await phone.download("library", "ws:reports/q3 summary.md");
      if ("ok" in r) break;
      if (Date.now() > end) throw new Error(r.error);
    }
  }, 30_000);
});
