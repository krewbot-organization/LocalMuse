// Every Authenticator in this repo against the shared contract.
import { describe } from "bun:test";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { DeviceTokens } from "../../src/devices/authenticator.ts";
import { DeviceRegistry } from "../../src/devices/device-registry.ts";
import { authenticatorContract } from "./authenticator.contract.ts";

describe("Authenticator", () => {
  authenticatorContract("device tokens", async () => {
    const db = openDatabase(":memory:");
    const devices = new DeviceRegistry(db, new EventHub(db));
    await devices.ensureHostDevice("This Mac", "mac");
    return {
      auth: new DeviceTokens(devices),
      newDevice: async (name) => {
        const { code } = await devices.createPairingCode();
        const { device, token } = await devices.pair(code, name, "iphone");
        return { device, credential: token };
      },
      remove: async (device) => devices.remove(device.id),
    };
  });
});
