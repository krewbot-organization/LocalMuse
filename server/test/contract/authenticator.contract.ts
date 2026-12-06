// The contract every Authenticator passes (AGENTS.md, "Platforms and extension points").
import { expect, test } from "bun:test";
import type { Authenticator } from "../../src/devices/authenticator.ts";
import type { Device } from "../../src/protocol/models.ts";

export interface AuthenticatorFixture {
  auth: Authenticator;
  /** A device with a valid credential for it, made the way this implementation's devices get one. */
  newDevice(name: string): Promise<{ device: Device; credential: string }>;
  /** The device stops being allowed (removed by the user, or by an admin). */
  remove(device: Device): Promise<void>;
}

export function authenticatorContract(name: string, setup: () => Promise<AuthenticatorFixture>): void {
  test(`${name}: no credential, or one it doesn't know, is refused`, async () => {
    const { auth } = await setup();
    for (const c of [undefined, null, "", "not-a-credential", "x".repeat(400)]) {
      expect(await auth.authenticate(c)).toEqual({ error: "unauthorized" });
    }
  });

  test(`${name}: a device's credential is that device, and only that device`, async () => {
    const f = await setup();
    const a = await f.newDevice("Phone A");
    const b = await f.newDevice("Phone B");
    expect(await f.auth.authenticate(a.credential)).toMatchObject({ device: { id: a.device.id, name: "Phone A" } });
    expect(await f.auth.authenticate(b.credential)).toMatchObject({ device: { id: b.device.id, name: "Phone B" } });
    // A near miss is not the device.
    expect(await f.auth.authenticate(`${a.credential.slice(0, -1)}${a.credential.endsWith("A") ? "B" : "A"}`)).toEqual({
      error: "unauthorized",
    });
  });

  test(`${name}: a removed device is refused, and the others still work`, async () => {
    const f = await setup();
    const a = await f.newDevice("Phone A");
    const b = await f.newDevice("Phone B");
    await f.remove(a.device);
    expect("error" in (await f.auth.authenticate(a.credential))).toBe(true);
    expect(await f.auth.authenticate(b.credential)).toMatchObject({ device: { id: b.device.id } });
  });
}
