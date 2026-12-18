import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { pairDevice } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { FakeApns } from "../support/fake-apns.ts";
import { startTestServer, textOf } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const provider of ["claude-subscription", "anthropic"] as const)
  test(
    provider + " — iPhone away, replay, cancel and foreground",
    async () => {
      const apns = new FakeApns();
      await apns.start();
      const t = await startTestServer({ provider, apnsHosts: { sandbox: apns.url, production: apns.url } });
      try {
        const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
        await t.host.call("push.setKey", {
          keyId: "KEY1234567",
          teamId: "TEAM123456",
          key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        });
        const { link } = await t.host.call("pairing.create", {});
        const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
        const phone = await t.connect(t.baseUrl, paired.token);
        await phone.sync();
        const address = { token: "cd".repeat(32), environment: "sandbox" as const, topic: "com.example.krewbot" };
        await phone.call("devices.setPushToken", { ...address, token: "ab".repeat(32) });
        const chatId = t.mainChatId;
        const text = "Checked all eight entries and finished the report while the phone was away.";
        t.fake.enqueue({ text, chunkDelayMs: 150 });
        const params = { chatId, text: "private prompt", clientMsgId: "retry" };
        const { message } = await phone.call("messages.send", params);
        const messageId = message.id;
        expect((await phone.call("messages.send", params)).message.id).toBe(messageId);
        expect((await t.host.call("messages.activity", { messageId, address })).phase).toBe("inactive");
        await phone.waitFor((e) => e.type === "part.delta");
        expect((await phone.call("messages.activity", { messageId, address })).phase).toBe("writing");
        const seq = phone.lastSeq;
        phone.close();
        await until("offline", () => !t.app.services.devices.pushTargets()[0]?.connected);
        await t.app.services.turns.idle(chatId);
        await t.app.services.push.settled();
        const alerts = () => apns.received.filter((r) => r.pushType === "alert");
        expect(alerts().map((r) => r.body.aps.alert.body)).toEqual(["Your reply is ready."]);
        expect(alerts()[0]?.path).toBe("/3/device/" + "ab".repeat(32));
        const updates = apns.received.filter((r) => r.pushType === "liveactivity");
        expect(updates).toHaveLength(2);
        expect(updates[0]).toMatchObject({
          topic: address.topic + ".push-type.liveactivity",
          path: "/3/device/" + address.token,
          body: { aps: { event: "update", "content-state": { phase: "writing" } } },
        });
        expect(updates[1]?.body).toMatchObject({ aps: { event: "end", "content-state": { phase: "done" } } });
        expect(JSON.stringify(apns.received)).not.toContain("private prompt");
        const back = await t.connect(t.baseUrl, paired.token);
        back.lastSeq = seq;
        await back.sync();
        expect(
          back.events.some((e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === text),
        ).toBe(true);
        expect((await back.call("messages.activity", { messageId, address })).phase).toBe("inactive");
        t.fake.enqueue({ text: "Already here." });
        await back.call("messages.send", { chatId, text: "in front" });
        await t.app.services.turns.idle(chatId);
        t.fake.enqueue({ text, chunkDelayMs: 200 });
        const next = await back.call("messages.send", { chatId, text: "stop" });
        await back.call("messages.activity", { messageId: next.message.id, address });
        back.close();
        await until("offline", () => !t.app.services.devices.pushTargets()[0]?.connected);
        await t.host.call("turn.cancel", { chatId });
        await t.app.services.turns.idle(chatId);
        await t.app.services.push.settled();
        expect(alerts()).toHaveLength(1);
        expect(apns.received.at(-1)?.body).toMatchObject({ aps: { event: "end", "content-state": { phase: "stopped" } } });
        t.fake.reset();
        const failing = await t.connect(t.baseUrl, paired.token);
        t.fake.route = () => ({
          refuse: { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "private failure" } } },
        });
        await failing.call("messages.send", { chatId, text: "fails" });
        failing.close();
        await until("offline", () => !t.app.services.devices.pushTargets()[0]?.connected);
        await t.app.services.turns.idle(chatId);
        await t.app.services.push.settled();
        expect(alerts().map((r) => r.body.aps.alert.body)).toEqual([
          "Your reply is ready.",
          "I couldn’t finish your request. Open the chat to see why.",
        ]);
        expect(JSON.stringify(apns.received)).not.toContain("private failure");
        t.fake.reset();
        const removed = await t.connect(t.baseUrl, paired.token);
        t.fake.enqueue({ text, chunkDelayMs: 150 });
        const last = await removed.call("messages.send", { chatId, text: "remove device" });
        await removed.waitFor((e) => e.type === "part.delta");
        await removed.call("messages.activity", { messageId: last.message.id, address });
        await t.app.services.push.settled();
        const count = apns.received.length;
        expect(apns.received.at(-1)?.pushType).toBe("liveactivity");
        removed.close();
        await t.host.call("devices.remove", { deviceId: paired.device.id });
        await t.app.services.turns.idle(chatId);
        await t.app.services.push.settled();
        expect(apns.received).toHaveLength(count);
      } finally {
        await t.stop();
        apns.stop();
      }
    },
    60000,
  );

test("one assistant activity stays registered until its last worker settles offline", async () => {
  const provider = "anthropic";
  const apns = new FakeApns();
  await apns.start();
  const t = await startTestServer({ provider, apnsHosts: { sandbox: apns.url, production: apns.url } });
  try {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    await t.host.call("push.setKey", {
      keyId: "KEY1234567",
      teamId: "TEAM123456",
      key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
    const phone = await t.connect(t.baseUrl, paired.token);
    await phone.sync();
    const address = { token: "cd".repeat(32), environment: "sandbox" as const, topic: "com.example.krewbot" };
    await phone.call("devices.setPushToken", { ...address, token: "ab".repeat(32) });
    const chatId = t.mainChatId;

    const { chats, push } = t.app.services;
    const first = chats.createWorker(chatId, "One", { asker: "" });
    const second = chats.createWorker(chatId, "Two", { asker: "" });
    await phone.call("session.ongoingWork", { address });
    await phone.call("session.ongoingWork", { address });
    phone.close();
    await until("offline", () => !t.app.services.devices.pushTargets()[0]?.connected);
    chats.endStopped(first.id);
    await push.settled();
    const events = () => apns.received.filter((r) => r.pushType === "liveactivity").map((r) => r.body.aps.event);
    expect(events()).toEqual(["update"]);
    chats.endStopped(second.id);
    await until("activity ended", () => events().includes("end"));
    await push.settled();
    expect(events()).toEqual(["update", "end"]);
  } finally {
    await t.stop();
    apns.stop();
  }
}, 20000);
