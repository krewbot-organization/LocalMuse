// UX-18: device names people can tell apart. Wherever devices are listed, two that share a name (iOS gives apps only
// "iPhone", and an iPhone or iPad pairs under its model's name, so two of the same model do) are numbered in pairing
// order: "iPhone 15 Pro", "iPhone 15 Pro (2)". The same rule as the apps' DeviceNames.labels.
import type { Device } from "../protocol/models.ts";

/** Each device's listed name by id: the name, numbered "(2)", "(3)" … after the first paired with it (case and
 * surrounding spaces ignored). */
export function deviceLabels(devices: Pick<Device, "id" | "name" | "pairedAt">[]): Map<string, string> {
  const seen = new Map<string, number>();
  const out = new Map<string, string>();
  const sorted = devices.toSorted((a, b) => a.pairedAt - b.pairedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const d of sorted) {
    const name = d.name.trim();
    const n = (seen.get(name.toLowerCase()) ?? 0) + 1;
    seen.set(name.toLowerCase(), n);
    out.set(d.id, n === 1 ? name : `${name} (${n})`);
  }
  return out;
}

/** One device's listed name among `devices`. */
export function deviceLabel(d: Pick<Device, "id" | "name">, devices: Pick<Device, "id" | "name" | "pairedAt">[]): string {
  return deviceLabels(devices).get(d.id) ?? d.name;
}
