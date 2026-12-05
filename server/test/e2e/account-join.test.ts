// The KrewBot account at a running server (the cloud's apple-sign-in-spec.md §5, D192–D196): a self-hosted assistant
// is on no account (D193): no owner, every paired device equal. Apple's keys and the account log are local stand-ins.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountHash } from "../../src/account/apple.ts";
import type { LocalMuseClient } from "../../src/client/client.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import type { Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const SAM = "009999.sam";
let t: TestServer;
let apple: Awaited<ReturnType<typeof fakeAppleId>>;
let cloud: ReturnType<typeof Bun.serve>;
let phone: LocalMuseClient;
const logEntries: string[] = [];

async function until<T>(what: string, f: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

type AccountInternals = {
  d: {
    identity: Identity;
    hosted: () => { ownerHash?: string; root?: string } | undefined;
    db: { query(q: string): { run(...a: unknown[]): unknown } };
  };
};
const internals = () => t.app.services.account as unknown as AccountInternals;
const aidKey = () => internals().d.identity.publicJwk;

beforeAll(async () => {
  apple = await fakeAppleId();
  cloud = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/keys") return apple.fetch(req);
      if (url.pathname === "/v1/account/log") {
        const { after } = (await req.json()) as { after?: string };
        return Response.json({ entries: logEntries.slice(Number(after ?? 0)), cursor: String(logEntries.length) });
      }
      return new Response("no", { status: 404 });
    },
  });
  t = await startTestServer();
  const file = join(t.dirs.dataDir, "settings.json");
  const base = `http://127.0.0.1:${cloud.port}`;
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cloud: { url: base }, account: { appleKeysUrl: `${base}/keys` } }, null, 2),
  );
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  phone = await t.connect(t.baseUrl, (await devices.addDevice("Lee's iPhone", "iphone", false)).token);
  await until("the settings", () => t.app.services.settings.file.value.account?.appleKeysUrl !== undefined);
}, 30_000);
afterAll(async () => {
  await t?.stop();
  cloud?.stop(true);
}, 30_000);

describe("self-hosted: on no account (D193)", () => {
  test("no owner and no account methods; any paired device makes codes and removes devices; no roles", async () => {
    const s = await t.host.call("account.status", {});
    expect(s.owner).toBeUndefined();
    expect(s).toMatchObject({ guests: [], devices: [], log: [] });
    expect(s.publicJwk).toEqual(aidKey() as PublicJwk);
    await expect(phone.call("account.status", {})).rejects.toThrow("Only the machine running KrewBot");
    // account.setOwner and the rest are gone (old Mac apps get "method not found").
    await expect((phone.call as (m: string, p: object) => Promise<unknown>)("account.setOwner", {})).rejects.toThrow();
    // The iPhone makes a code (D193: not only the host, not only an "owner"), and removes another device.
    expect((await phone.call("pairing.create", {})).code).toBeTruthy();
    const devices = t.app.services.devices;
    const other = await devices.pair((await devices.createPairingCode()).code, "Old iPad", "iphone");
    // Even one with an account from before D193 counts as nothing special.
    devices.setAccount(other.device.id, { oh: await accountHash(SAM), joinedVia: "code-grant" });
    const listed = (await phone.call("devices.list", {})).devices;
    expect(listed.every((d) => d.role === undefined && d.shared === undefined)).toBe(true);
    await phone.call("devices.remove", { deviceId: other.device.id });
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === other.device.id)).toBe(false);
    expect(phone.contractViolations).toEqual([]);
  });
});
