// Who is calling (design §4, structure review S11). Every device request and WebSocket carries one
// credential; the Authenticator says which device it belongs to. The default is the device tokens handed
// out at pairing; a server behind a gateway would check a token the gateway signed instead.
import type { Device } from "../protocol/models.ts";
import type { DeviceRegistry } from "./device-registry.ts";

export type AuthResult = { device: Device } | { error: "unauthorized" | "device_removed" };

export interface Authenticator {
  /** The device a request's credential belongs to; an error when there's none, it's unknown, or the device was removed. */
  authenticate(credential: string | null | undefined): Promise<AuthResult>;
}

/** The device tokens from pairing (only their SHA-256 is stored, design §4). */
export class DeviceTokens implements Authenticator {
  constructor(private readonly devices: DeviceRegistry) {}

  authenticate(credential: string | null | undefined): Promise<AuthResult> {
    return this.devices.authenticate(credential);
  }
}
