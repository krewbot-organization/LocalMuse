// S6: a pairing link the new server gives for the old host Mac is made relay only (migration.ts relayOnly).
import { expect, test } from "bun:test";
import { relayOnly } from "../../src/migration/migration.ts";
import { decodePairingLink, encodePairingLink } from "../../src/protocol/http.ts";

const payload = { v: 1 as const, serverId: "srv", name: "Muse", addresses: ["wss://192.168.1.5:47111"], fingerprint: "ab12", code: "c0de" };
const relay = {
  aid: "aid1",
  key: { kty: "EC" as const, crv: "P-256" as const, x: "x", y: "y" },
  ticket: "tk",
  secret: "sec",
  relayUrl: "wss://relay.example",
};

test("the direct route is taken out; the relay half and the code stay", () => {
  const out = relayOnly(encodePairingLink(payload, relay), "aid1");
  expect(decodePairingLink(out)).toEqual({ ...payload, addresses: [], fingerprint: "" });
  const q = new URL(out).searchParams;
  expect(Object.fromEntries(["a", "t", "s", "r"].map((k) => [k, q.get(k)]))).toEqual({
    a: "aid1",
    t: "tk",
    s: "sec",
    r: "wss://relay.example",
  });
  expect(JSON.parse(Buffer.from(q.get("k")!, "base64url").toString())).toEqual(relay.key);
});

test("a link without the relay half, or for another assistant, is refused", () => {
  expect(() => relayOnly(encodePairingLink(payload), "aid1")).toThrow(/no relay route/);
  expect(() => relayOnly(encodePairingLink(payload, relay), "other")).toThrow(/another assistant/);
});
