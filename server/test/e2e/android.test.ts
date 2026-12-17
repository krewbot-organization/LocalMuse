import { expect, test } from "bun:test";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { startTestServer } from "../support/harness.ts";

for (const provider of ["anthropic", "claude-subscription"] as const) {
  test(
    provider + " Android direct pairing, phone lists and revocation",
    async () => {
      const t = await startTestServer({ provider });
      try {
        const { code } = decodePairingLink((await t.host.call("pairing.create", {})).link);
        const phone = await pairDevice(t.baseUrl, code, "Pixel", "android");
        expect(phone.device.platform).toBe("android");
        await expect(pairDevice(t.baseUrl, code, "Replay", "android")).rejects.toThrow();
        const client = await t.connect(t.baseUrl, phone.token);
        try {
          expect((await client.call("chats.list", {})).chats.map((c) => c.id)).toContain(t.mainChatId);
          await client.call("messages.list", { chatId: t.mainChatId });
          await client.call("approvals.list", { status: "pending" });
          await client.call("feed.list", {});
          await client.call("tracking.list", {});
          await client.call("spaces.list", {});
          await t.host.call("devices.remove", { deviceId: phone.device.id });
          await expect(t.connect(t.baseUrl, phone.token)).rejects.toThrow();
        } finally {
          client.close();
        }
      } finally {
        await t.stop();
      }
    },
    30000,
  );
}
