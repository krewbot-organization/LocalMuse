// Two Macs on one account: the latest to register runs the tools; when it leaves (it sleeps), the other takes over.
// A Mac that hasn't allowed this assistant never displaces one that has.
import { expect, test } from "bun:test";
import { MacBridge } from "../../src/mac/mac-bridge.ts";

const send = () => {};

test("the account's other connected Mac takes over when the one in use leaves", () => {
  const mac = new MacBridge();
  mac.register("desk", ["mac_notes"], send, false, "", "Desk Mac");
  mac.register("laptop", ["mac_notes"], send, false, "", "Laptop");
  expect(mac.nameOf()).toBe("Laptop");
  mac.unregister("laptop");
  expect(mac.has("mac_notes")).toBe(true);
  expect(mac.nameOf()).toBe("Desk Mac");
  mac.unregister("desk");
  expect(mac.connectedFor()).toBe(false);
});

test("a Mac with no tools never displaces one with them, and is what's left when that one goes", () => {
  const mac = new MacBridge();
  const locks: boolean[] = [];
  mac.onLockChanged((l) => locks.push(l));
  mac.register("desk", ["mac_notes"], send, false, "", "Desk Mac");
  mac.register("other", [], send, false, "", "Other Mac");
  expect(mac.nameOf()).toBe("Desk Mac");
  mac.setLocked("desk", true);
  mac.unregister("desk");
  expect(locks).toEqual([true, false]);
  expect(mac.connectedFor()).toBe(true);
  expect(mac.notAllowed()).toBe(true);
});

test("another account's Mac is never used", () => {
  const mac = new MacBridge();
  mac.register("mine", ["mac_notes"], send, false, "", "My Mac");
  mac.register("guest", ["mac_notes"], send, false, "guest-account", "Guest's Mac");
  mac.unregister("mine");
  expect(mac.connectedFor()).toBe(false);
  expect(mac.has("mac_notes", "guest-account")).toBe(true);
});
