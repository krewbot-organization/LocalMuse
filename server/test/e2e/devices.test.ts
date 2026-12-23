import { UNSHOWN_PHOTO } from "../../src/turns/turn-runner.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { pemFingerprint } from "../../src/net/tls.ts";
import { CloseCodes, type PublicJwk } from "../../src/protocol/http.ts";
import { kvSet } from "../../src/db/database.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";
import { keyProof, pairNonce } from "../support/relay-device.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("pairing", () => {
  test("a QR link pairs an iPhone over the LAN with the pinned certificate, and the phone chats", async () => {
    const { link, expiresAt } = await t.host.call("pairing.create", {});
    expect(expiresAt - Date.now()).toBeGreaterThan(4 * 60_000);
    const payload = decodePairingLink(link);
    const info = await t.host.call("server.info", {});
    expect(payload.serverId).toBe(info.serverId);
    // The fingerprint in the QR is the LAN certificate's.
    const cert = readFileSync(join(t.dirs.dataDir, "certs/lan.crt"), "utf8");
    expect(payload.fingerprint).toBe(await pemFingerprint(cert));
    expect(payload.fingerprint).toBe(info.certFingerprint);

    const paired = await pairDevice(t.lanUrl, payload.code, "Alex's iPhone", "iphone", { insecureTls: true });
    expect(paired.serverId).toBe(info.serverId);
    const phone = await t.connect(t.lanUrl, paired.token, { insecureTls: true });

    t.fake.enqueue({ text: "Hello phone." });
    const { chat } = await phone.call("chats.create", { title: "From the phone" });
    await phone.call("messages.send", { chatId: chat.id, text: "hi" });
    const done = await phone.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.chatId === chat.id && e.message.author === "agent" && e.message.status === "complete",
      60_000,
    );
    if (done.type === "message.upserted") expect(textOf(done.message)).toBe("Hello phone.");

    const { devices } = await t.host.call("devices.list", {});
    expect(devices.map((d) => [d.name, d.platform, d.isHost])).toEqual([
      ["This Mac", "mac", true], // the harness runs the server as a Mac (onMac), on any OS
      ["Alex's iPhone", "iphone", false],
    ]);
    expect(devices[1]!.connected).toBe(true);

    // Codes are single use.
    await expect(pairDevice(t.baseUrl, payload.code, "Another", "iphone")).rejects.toThrow("expired or was already used");
    // The owner's phone makes codes too.
    expect((await phone.call("pairing.create", {})).code).toBeTruthy();
    phone.close();
  }, 90_000);

  test("expired codes don't work", async () => {
    const { code } = await t.app.services.devices.createPairingCode(undefined, -1);
    await expect(pairDevice(t.baseUrl, code, "Late", "iphone")).rejects.toThrow("expired or was already used");
  });

  test("once a device pairs, every other open code stops working", async () => {
    const first = await t.app.services.devices.createPairingCode();
    const second = await t.app.services.devices.createPairingCode();
    await pairDevice(t.baseUrl, first.code, "First", "iphone");
    await expect(pairDevice(t.baseUrl, second.code, "Second", "iphone")).rejects.toThrow("expired or was already used");
  });

  test("removing a device disconnects it and it gets a distinct 'device removed' error", async () => {
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Old phone", "iphone");
    const phone = await t.connect(t.baseUrl, paired.token);
    await t.host.call("devices.remove", { deviceId: paired.device.id });
    await until("the phone to be disconnected", () => phone.closeCode !== undefined);
    expect(phone.closeCode).toBe(CloseCodes.DeviceRemoved);
    const res = await fetch(`${t.baseUrl}/ws`, { headers: { authorization: `Bearer ${paired.token}` } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("device_removed");
    const unknown = await fetch(`${t.baseUrl}/ws`, { headers: { authorization: "Bearer nope" } });
    expect(((await unknown.json()) as { error: string }).error).toBe("unauthorized");
    // The host can't be removed.
    const host = (await t.host.call("devices.list", {})).devices.find((d) => d.isHost)!;
    await expect(t.host.call("devices.remove", { deviceId: host.id })).rejects.toThrow("can't be removed");
  });
});

describe("attachments", () => {
  const upload = async (body: Blob, name: string, type: string) => {
    const res = await fetch(`${t.baseUrl}/attachments`, {
      method: "POST",
      body,
      headers: {
        authorization: `Bearer ${readFileSync(t.app.hostTokenPath, "utf8")}`,
        "x-filename": encodeURIComponent(name),
        "content-type": type,
      },
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  test("images go to the model; other files are put in the workspace for the agent", async () => {
    // 1x1 PNG
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const img = await upload(new Blob([png]), "photo.png", "image/png");
    const doc = await upload(new Blob(["quarterly numbers"]), "Q3 report.txt", "text/plain");
    expect(img.status).toBe(200);
    expect(img.body.attachment.kind).toBe("image");

    t.fake.enqueue({ text: "Seen." });
    const { chat } = await t.host.call("chats.create", { title: "Files" });
    await t.ask(chat.id, "look at these", { attachmentIds: [img.body.attachment.id, doc.body.attachment.id] });
    const req = t.fake.mainRequests.at(-1)!;
    expect(req.hasImage).toBe(true);
    const savedPath = join(t.dirs.userDir, "workspace/attachments/Q3 report.txt");
    expect(req.lastUser).toContain(`[Attached file: Q3 report.txt, saved at ${savedPath}]`);
    expect(readFileSync(savedPath, "utf8")).toBe("quarterly numbers");

    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages[0]!.parts.filter((p) => p.type === "attachment").map((p) => (p.type === "attachment" ? p.name : ""))).toEqual([
      "photo.png",
      "Q3 report.txt",
    ]);
    const back = await fetch(`${t.baseUrl}/attachments/${img.body.attachment.id}`, {
      headers: { authorization: `Bearer ${readFileSync(t.app.hostTokenPath, "utf8")}` },
    });
    expect(Buffer.from(await back.arrayBuffer()).equals(png)).toBe(true);
  }, 60_000);

  // People thought a photo was seen when it wasn't: from an older app, a HEIC or a photo over 5 MB reached the model
  // as a saved file only. The model is told it hasn't seen it, so it says so rather than pretend.
  test("a photo the model isn't shown (HEIC, over 5 MB): the model is told it hasn't seen it; an SVG is a plain file", async () => {
    const heic = await upload(new Blob([new Uint8Array(64)]), "IMG_0042.HEIC", "image/heic");
    const big = await upload(new Blob([new Uint8Array(6 * 1024 * 1024)]), "IMG_0043.jpg", "image/jpeg");
    const svg = await upload(new Blob(["<svg/>"]), "logo.svg", "image/svg+xml");
    t.fake.enqueue({ text: "I couldn't see those." });
    const { chat } = await t.host.call("chats.create", { title: "Photos" });
    await t.ask(chat.id, "what's in these?", {
      attachmentIds: [heic.body.attachment.id, big.body.attachment.id, svg.body.attachment.id],
    });
    const req = t.fake.mainRequests.at(-1)!;
    expect(req.hasImage).toBe(false);
    for (const name of ["IMG_0042.HEIC", "IMG_0043.jpg"]) {
      expect(req.lastUser).toContain(
        `[Attached photo: ${name}, saved at ${join(t.dirs.userDir, "workspace/attachments", name)}. ${UNSHOWN_PHOTO}]`,
      );
    }
    expect(req.lastUser).toContain(`[Attached file: logo.svg, saved at `);
  }, 60_000);

  test("files over 25 MB are refused", async () => {
    const big = await upload(new Blob([new Uint8Array(25 * 1024 * 1024 + 1)]), "big.bin", "application/octet-stream");
    expect(big.status).toBe(413);
  });
});

describe("both routes in one QR (a self-hosted server with a relay)", () => {
  test("the QR carries the relay too; a direct pairing with the device's key also gets a pass, and spends the ticket", async () => {
    const file = join(t.dirs.dataDir, "settings.json");
    const relayUrl = "ws://127.0.0.1:9"; // nothing there: only the QR and the pass are under test
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relayUrl } }, null, 2));
    await until("the relay setting", async () => (await t.host.call("relay.status", {})).url === relayUrl);
    const { aid } = await t.host.call("relay.status", {});
    // Not registered with the relay: the QR has the direct route only.
    expect(new URL((await t.host.call("pairing.create", {})).link).searchParams.has("a")).toBe(false);
    kvSet(t.app.services.db, "relay.registeredBy", "device");

    const { link } = await t.host.call("pairing.create", {});
    const q = new URL(link).searchParams;
    expect([...q.keys()]).toEqual(["d", "a", "k", "t", "s", "r"]);
    expect(q.get("a")).toBe(aid);
    expect(q.get("r")).toBe(relayUrl);
    expect(decodePairingLink(link).code).toBeTruthy(); // apps that know only `d` still pair
    const jti = JSON.parse(Buffer.from(q.get("t")!.split(".")[1]!, "base64url").toString()).jti as string;

    const phone = await generateIdentity();
    const code1 = decodePairingLink(link).code;
    const paired = await pairDevice(t.baseUrl, code1, "Home iPhone", "iphone", {
      deviceKey: phone.publicJwk as PublicJwk,
      proof: await keyProof(phone, aid, await pairNonce(code1)),
    });
    expect(paired.relay).toMatchObject({ url: relayUrl, aid });
    expect(paired.relay!.key).toEqual(JSON.parse(Buffer.from(q.get("k")!, "base64url").toString()));
    // The pass is the device's (known by its key from now on), and the QR's ticket is spent.
    const gate = t.app.services.relayGate;
    expect(await gate.admit(phone.id, { pass: paired.relay!.pass }, Math.floor(Date.now() / 1000))).toEqual({ ok: true });
    expect(t.app.services.devices.byDid(phone.id)).toEqual({ id: paired.device.id, removed: false });
    expect(await gate.redeemTicket(jti, q.get("s"))).toBe(false);

    // Without a key, a direct pairing gets no relay route.
    const plain = await pairDevice(t.baseUrl, decodePairingLink((await t.host.call("pairing.create", {})).link).code, "Old app", "iphone");
    expect(plain.relay).toBeUndefined();

    // The same key paired again (its app forgot the pairing) with a good proof: the old record is retired.
    const code3 = decodePairingLink((await t.host.call("pairing.create", {})).link).code;
    const again = await pairDevice(t.baseUrl, code3, "Home iPhone", "iphone", {
      deviceKey: phone.publicJwk as PublicJwk,
      proof: await keyProof(phone, aid, await pairNonce(code3)),
    });
    expect(again.device.id).not.toBe(paired.device.id);
    expect(t.app.services.devices.byDid(phone.id)).toEqual({ id: again.device.id, removed: false });
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === paired.device.id)).toBe(false);
    // A proof that doesn't check out (a wrong clock, most often) is 400 bad_proof.
    const code4 = decodePairingLink((await t.host.call("pairing.create", {})).link).code;
    const res = await fetch(`${t.baseUrl.replace(/^ws/, "http")}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: code4,
        name: "Skewed iPhone",
        platform: "iphone",
        deviceKey: phone.publicJwk,
        proof: await keyProof(phone, aid, await pairNonce(code4), Math.floor(Date.now() / 1000) - 3600),
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_proof" });

    // Used through the relay first (its ticket redeemed): the QR's code is spent.
    const qr2 = new URL((await t.host.call("pairing.create", {})).link).searchParams;
    const jti2 = JSON.parse(Buffer.from(qr2.get("t")!.split(".")[1]!, "base64url").toString()).jti as string;
    expect(await gate.redeemTicket(jti2, qr2.get("s"))).toBe(true);
    const code2 = decodePairingLink(`krewbot://pair?${qr2}`).code;
    await expect(pairDevice(t.baseUrl, code2, "Copier", "iphone")).rejects.toThrow("expired or was already used");

    // Back to no relay for the other tests.
    const s = JSON.parse(readFileSync(file, "utf8"));
    delete s.relay;
    writeFileSync(file, JSON.stringify(s, null, 2));
    await until("no relay setting", async () => (await t.host.call("relay.status", {})).url === undefined);
  }, 30_000);
});
