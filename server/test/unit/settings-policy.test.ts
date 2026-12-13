// The policy file: defaults under settings.json, enforced values over it and locked.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RELAY_URL, relayUrlOf, SettingsFile } from "../../src/settings/settings-file.ts";

const dirs: string[] = [];
function setup(policy: object | string | undefined, own?: object) {
  const dir = mkdtempSync(join(tmpdir(), "lm-policy-"));
  dirs.push(dir);
  const policyPath = join(dir, "policy.json");
  if (policy !== undefined) writeFileSync(policyPath, typeof policy === "string" ? policy : JSON.stringify(policy));
  const path = join(dir, "settings.json");
  if (own) writeFileSync(path, JSON.stringify(own));
  return { path, policyPath };
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("defaults apply until the person sets their own; enforced values win over settings.json", () => {
  const { path, policyPath } = setup(
    { defaults: { assistantName: "Muse", relay: { url: "wss://default.example" } }, enforced: { relay: { url: "wss://relay.example" } } },
    { user: { name: "Lee" }, relay: { url: "wss://mine.example" } },
  );
  const f = new SettingsFile(path, policyPath);
  expect(f.value.assistantName).toBe("Muse");
  expect(f.value.user?.name).toBe("Lee");
  expect(f.value.relay?.url).toBe("wss://relay.example");
  expect(f.enforcedPaths).toEqual(["relay.url"]);
});

test("changing an enforced value is refused; other changes are written without the enforced ones", () => {
  const { path, policyPath } = setup({ enforced: { relay: { url: "wss://relay.example" }, gateway: { url: "http://gw:8081" } } });
  const f = new SettingsFile(path, policyPath);
  expect(() => f.update((d) => (d.relay = { url: "wss://other.example" }))).toThrow("relay.url: managed by the policy");
  f.update((d) => (d.user = { name: "Lee" }));
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ user: { name: "Lee" } });
  expect(f.value.gateway?.url).toBe("http://gw:8081");
});

test("no policy file: settings.json alone", () => {
  const { path, policyPath } = setup(undefined, { user: { name: "Lee" } });
  const f = new SettingsFile(path, policyPath);
  expect(f.value).toEqual({ user: { name: "Lee" } });
  expect(f.enforcedPaths).toEqual([]);
});

test("a policy that doesn't fit the schema stops the server rather than being ignored", () => {
  const bad = setup({ enforced: { relay: { url: "http://not-a-websocket" } } });
  expect(() => new SettingsFile(bad.path, bad.policyPath)).toThrow("is invalid");
  const garbage = setup("{not json");
  expect(() => new SettingsFile(garbage.path, garbage.policyPath)).toThrow("is invalid");
});

test("relay.url: absent is the KrewBot relay, a URL overrides it, an empty string turns it off", () => {
  expect(relayUrlOf({})).toBe(DEFAULT_RELAY_URL);
  expect(DEFAULT_RELAY_URL).toBe("wss://localmuse-relay.threenineosevenllc.workers.dev");
  expect(relayUrlOf({ relay: { url: "wss://mine.example" } })).toBe("wss://mine.example");
  expect(relayUrlOf({ relay: { url: "" } })).toBeUndefined();
  expect(relayUrlOf({}, null)).toBeUndefined(); // tests: no default
  const { path } = setup(undefined, { relay: { url: "" } });
  expect(new SettingsFile(path, join(path, "..", "none.json")).value.relay?.url).toBe("");
});

test("a policy can turn the name model off (telemetry.nameModel); on unless turned off", () => {
  const off = setup({ enforced: { telemetry: { nameModel: false } } });
  const f = new SettingsFile(off.path, off.policyPath);
  expect(f.value.telemetry?.nameModel).toBe(false);
  expect(f.enforcedPaths).toEqual(["telemetry.nameModel"]);
  const none = setup(undefined);
  expect(new SettingsFile(none.path, none.policyPath).value.telemetry?.nameModel).toBeUndefined();
});
