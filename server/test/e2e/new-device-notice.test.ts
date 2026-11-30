// A genuinely new device is said in the main chat, with Remove in case it wasn't the user (design §4): not
// during first-run setup, not the same device pairing again with its key.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { kvSet } from "../../src/db/database.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import type { Message } from "../../src/protocol/models.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { keyProof, pairNonce } from "../support/relay-device.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

type Card = Extract<Message["parts"][number], { type: "card" }>;
const PASSCODE = "Set a passcode? Without one, anyone holding your unlocked phone can approve things.";
const all = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId, limit: 200 })).messages
    .flatMap((m) => m.parts)
    .filter((p): p is Card => p.type === "card" && p.card === "notice")
    .map((p) => p.notice!);
const notices = async () => (await all()).filter((n) => !n.text.startsWith(PASSCODE));
const passcodeOffers = async () => (await all()).filter((n) => n.text.startsWith(PASSCODE));
const newCode = async () => decodePairingLink((await t.host.call("pairing.create", {})).link).code;

describe("a new device's notice", () => {
  test("none while the first run isn't done: the user is pairing their own devices", async () => {
    await pairDevice(t.baseUrl, await newCode(), "Setup iPhone", "iphone");
    expect(await notices()).toEqual([]);
  });

  test("an iPhone paired with no passcode set is offered one, firmly, even during setup (decisions of 2026-11-15, Q7)", async () => {
    expect(await passcodeOffers()).toMatchObject([{ level: "warning" }]);
  });

  test("after setup a new device posts one, with Remove; the same key pairing again doesn't", async () => {
    t.app.services.settings.finishSetup();
    // The relay route (registered, any URL): pairing with the device's key is possible.
    kvSet(t.app.services.db, "relay.registeredBy", "device");
    const { aid } = await t.host.call("relay.status", {});
    const phone = await generateIdentity();
    const code = await newCode();
    const paired = await pairDevice(t.baseUrl, code, "Lee's iPad", "iphone", {
      deviceKey: phone.publicJwk as PublicJwk,
      proof: await keyProof(phone, aid, await pairNonce(code)),
    });
    expect(await notices()).toEqual([
      { text: "New device added: Lee's iPad (iPhone).", level: "info", action: { kind: "removeDevice", deviceId: paired.device.id } },
    ]);

    // Its app forgot the pairing and pairs again with the same key: the old record is replaced, nothing said.
    const code2 = await newCode();
    const again = await pairDevice(t.baseUrl, code2, "Lee's iPad", "iphone", {
      deviceKey: phone.publicJwk as PublicJwk,
      proof: await keyProof(phone, aid, await pairNonce(code2)),
    });
    expect(again.device.id).not.toBe(paired.device.id);
    expect(await notices()).toHaveLength(1);

    expect(await passcodeOffers()).toHaveLength(2); // each new iPhone; not the same key again, nor the CLI below

    // A CLI without a key is new too; the notice's Remove is devices.remove on its id.
    const cli = await pairDevice(t.baseUrl, await newCode(), "build box", "cli");
    const last = (await notices()).at(-1)!;
    expect(last).toEqual({
      text: "New device added: build box (CLI).",
      level: "info",
      action: { kind: "removeDevice", deviceId: cli.device.id },
    });
    // UX-18: a second device with the same name is numbered, in pairing order.
    const twin = await pairDevice(t.baseUrl, await newCode(), "build box", "cli");
    expect((await notices()).at(-1)!.text).toBe("New device added: build box (2) (CLI).");
    await t.host.call("devices.remove", { deviceId: twin.device.id });
    await t.host.call("devices.remove", { deviceId: cli.device.id });
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === cli.device.id)).toBe(false);
    // Already removed: the call says so plainly.
    await expect(t.host.call("devices.remove", { deviceId: cli.device.id })).rejects.toThrow("Device");
  });
});
