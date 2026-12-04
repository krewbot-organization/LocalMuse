// Live migration, Mac → container (design §17, decisions of 2026-11-08), end to end: a real source server,
// and a fake remote machine (test/support/fake-host: ssh runs locally, `docker run` starts the real server
// as a transfer target). Copy, check, a change after the first copy, handoff; then the devices and this Mac
// reach the new server through the relay (decided 2026-11-12: no Tailscale), with their own tokens and passes.
// The relay is the real one (localmuse-relay's Bun build, from the sibling checkout or RELAY_DIR) when it's
// there, so a phone on a relay session with the old server is seen to carry on with the new one; otherwise
// the stand-in (registration and the assistant link only).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalMuseClient } from "../../src/client/client.ts";
import { kvGet, kvSet } from "../../src/db/database.ts";
import { Migration } from "../../src/migration/migration.ts";
import type { MigrationStatus } from "../../src/protocol/models.ts";
import { decodePairingLink, type PublicJwk } from "../../src/protocol/http.ts";
import { pairDevice } from "../../src/client/client.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { keyProof, RelayDevice } from "../support/relay-device.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

const FAKE_HOST = join(import.meta.dir, "../support/fake-host");
const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const realRelay = existsSync(join(RELAY_DIR, "src/bun.ts"));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function until<T>(what: string, f: () => T | undefined | Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(200);
  }
}

describe("live migration to a container", () => {
  let t: TestServer;
  let root: string;
  let migration: Migration;
  let relay: { url: string; stop(): void; registered?: Array<{ aid: string }>; linked?: string[] };
  const checked: MigrationStatus[] = [];

  beforeAll(async () => {
    t = await startTestServer();
    if (realRelay) {
      const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
      const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
      // No accounts: nothing gets TURN, so the peers connect directly (host candidates), as on one network.
      relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: 1000 });
    } else relay = await standInRelay();
    root = mkdtempSync(join(tmpdir(), "krewbot-fakehost-"));
    process.env.FAKE_HOST_ROOT = root;
    process.env.FAKE_MODEL_URL = t.fake.url;
    process.env.FAKE_TAILNET_PORT = String(await freePort());
    migration = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      sshBin: join(FAKE_HOST, "ssh"),
      targetPort: await freePort(),
      image: "ghcr.io/krewbot-organization/krewbot:test",
      checked: (s) => checked.push(s),
    });
    // The one the RPC (migration.connectCredentials) asks.
    t.app.services.migration = migration;
  }, 60_000);

  // Whatever happened: no "container" (and nothing it started), tunnel or server outlives this file, since
  // the other test files run in this same process.
  afterAll(async () => {
    const step = async (what: string, f: () => unknown) => {
      try {
        await f();
      } catch (err) {
        console.error(`migration test clean-up: ${what}: ${String(err)}`);
      }
    };
    if (root && process.env.MIGRATION_DEBUG)
      for (const f of ["docker.log", "container.log"])
        if (existsSync(join(root, f))) console.log(`--- ${f}\n${readFileSync(join(root, f), "utf8").slice(-4000)}`);
    // Closes the tunnel and runs the fake `docker rm` (stops the container's process group). After a
    // handoff there's nothing to cancel: the container is stopped below.
    if (migration && !["moved", "handing_off"].includes(migration.status().phase)) await step("cancel", () => migration.cancel());
    const pidFile = root ? join(root, "container.pid") : "";
    if (pidFile && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      await step("stop the container", async () => {
        for (const signal of ["SIGTERM", "SIGKILL"] as const) {
          try {
            process.kill(-pid, signal);
          } catch {
            break; // already gone
          }
          await Bun.sleep(1000);
        }
      });
    }
    if (t) await step("stop the server", () => t.stop());
    if (relay) await step("stop the relay", () => relay.stop());
    for (const k of ["FAKE_HOST_ROOT", "FAKE_MODEL_URL", "FAKE_TAILNET_PORT"]) delete process.env[k];
    // The "container" starts no browser (fake-host/no-browser.ts); anything on its profile goes anyway (S7).
    if (root) Bun.spawnSync(["pkill", "-KILL", "-f", `user-data-dir=${root}/`], { stdout: "ignore", stderr: "ignore" });
    if (root) rmSync(root, { recursive: true, force: true });
  }, 30_000);

  test("inspecting a machine that can't be reached says so; a reachable one gets a plan", async () => {
    expect((await migration.inspect("root@unreachable.example")).reachable).toBe(false);
    const facts = await migration.inspect("root@vps.example");
    expect(facts.sudo).toBe(true);
    expect(facts).toMatchObject({ reachable: true, docker: true, existingContainer: false });
    const plan = migration.plan("root@vps.example", facts).join("\n");
    expect(plan).toContain("ghcr.io/krewbot-organization/krewbot:test");
    expect(plan).not.toContain("Tailscale");
  }, 30_000);

  test("an assistant that hasn't joined the relay can't move: its devices couldn't follow", () => {
    expect(() => migration.start("root@vps.example")).toThrow(/isn't on the relay/);
    expect(migration.status().phase).toBe("idle");
  });

  test("copy, check, a change after the copy, handoff: everything moves, and the devices follow through the relay", async () => {
    // Joined the relay (as the Mac app does): linked, and pairing links carry the route.
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
    const { aid } = await until("the relay url", async () => {
      const st = await t.host.call("relay.status", {});
      return st.url ? st : undefined;
    });
    relay.registered?.push({ aid });
    kvSet(t.app.services.db, "relay.registeredBy", "device");
    t.app.services.relayLink.relink();
    await until("the source's link", async () => (await t.host.call("relay.status", {})).link === "ready");

    // Data on the source: a chat with a reply, a workspace file, a file that will be deleted.
    const reply = await t.ask(t.mainChatId, "remember the milk");
    const ws = join(t.dirs.userDir, "workspace");
    writeFileSync(join(ws, "plan.md"), "v1");
    writeFileSync(join(ws, "old.txt"), "going away");
    // A phone paired at home that has the relay route (relay.enroll), and a tablet that never got it.
    const pair = async (name: string) => {
      const { link } = await t.host.call("pairing.create", {});
      const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, name, "iphone");
      return { paired, client: await t.connect(t.baseUrl, paired.token) };
    };
    const phone = await pair("Test iPhone");
    const phoneKey = await RelayDevice.create();
    const route = await phone.client.call("relay.enroll", {
      publicJwk: phoneKey.identity.publicJwk as PublicJwk,
      proof: await keyProof(phoneKey.identity, aid, `enroll:${phone.paired.device.id}`),
    });
    const tablet = await pair("Test iPad");
    // With the real relay: the phone is also on a relay session with this server.
    const onRelay = realRelay ? await phoneKey.connect(relay.url, aid, { pass: route.pass }) : undefined;
    if (onRelay) expect(onRelay.deviceId).toBe(phone.paired.device.id);

    migration.start("root@vps.example");
    const ready = await until("the check", () => checked.at(-1), 240_000);
    expect(ready.checks.filter((c) => !c.ok)).toEqual([]);
    expect(ready.phase).toBe("ready");
    expect(ready.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(["Relay", "Devices", "Records", "Files", "Secrets", "Engine and model", "Browser"]),
    );
    expect(ready.checks.map((c) => c.name)).not.toContain("Tailscale");
    // The tablet is named: it can't follow, and the user is told before switching over.
    const devicesCheck = ready.checks.find((c) => c.name === "Devices")!.detail!;
    expect(devicesCheck).toContain("Test iPad");
    expect(devicesCheck).not.toContain("Test iPhone");
    expect(readFileSync(join(root, "docker.log"), "utf8")).toContain("-p 127.0.0.1:");
    // Tailscale isn't forced on at the target: it has what the source has (nothing here).
    expect(JSON.parse(readFileSync(join(root, "volume/settings.json"), "utf8")).tailscale?.enabled).toBeUndefined();

    // Changes after the first copy reach the new server with the final copy.
    const late = await t.ask(t.mainChatId, "one more thing");
    writeFileSync(join(ws, "plan.md"), "v2");
    unlinkSync(join(ws, "old.txt"));
    mkdirSync(join(ws, "new"), { recursive: true });
    writeFileSync(join(ws, "new", "idea.txt"), "fresh");

    const moved = phone.client.waitFor((e) => e.type === "server.moved", 120_000);
    const movedOnRelay = onRelay?.client.waitFor((e) => e.type === "server.moved", 120_000);
    const done = await migration.handoff();
    expect(done.phase).toBe("moved");
    // No direct address to go to: the devices reconnect through the relay.
    expect(await moved).toMatchObject({ addresses: [] });
    if (movedOnRelay) expect(await movedOnRelay).toMatchObject({ addresses: [] });
    void tablet;

    // The old server let go of the relay, and doesn't link again (not even when relay.url changes).
    expect(t.app.services.relayLink.state().state).toBe("off");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: `${relay.url}/` } }, null, 2));
    await Bun.sleep(1500);
    expect(t.app.services.relayLink.state().state).toBe("off");
    // The relay session with the old server ends, so the phone reconnects (to the new one).
    if (onRelay) await onRelay.closed;

    // The old server is frozen: nothing new starts there.
    await expect(t.host.call("messages.send", { chatId: t.mainChatId, text: "still here?" })).rejects.toThrow(/moving/);
    // A device that comes back to it later is told it moved.
    const lateDevice = await LocalMuseClient.connect(t.baseUrl, phone.paired.token);
    expect(await lateDevice.waitFor((e) => e.type === "server.moved", 10_000)).toMatchObject({ addresses: [] });
    lateDevice.close();

    // The new server runs on the copy; the phone's token works there, the old host token doesn't.
    const ports = await until(
      "the new server's ports",
      () => readFileSync(join(root, "container.log"), "utf8").match(/Ports: (\{.*\})/)?.[1],
    );
    const target = `http://127.0.0.1:${JSON.parse(ports).internal}`;
    const phoneThere = await t.connect(target, phone.paired.token);
    const info = await phoneThere.call("server.info", {});
    expect(info.serverId).toBe(t.app.services.settings.serverId);
    expect(info.headless).toBe(true);
    // settings.json came along (its network section stays the target's own).
    expect(info.model.provider).toBe("claude-subscription");
    const main = (await phoneThere.call("chats.list", {})).chats.find((c) => c.kind === "main")!;
    const texts = (await phoneThere.call("messages.list", { chatId: main.id })).messages.map(textOf);
    expect(texts).toEqual(expect.arrayContaining([textOf(reply), textOf(late), "one more thing"]));
    const volume = join(root, "volume");
    expect(readFileSync(join(volume, "files/workspace/plan.md"), "utf8")).toBe("v2");
    expect(readFileSync(join(volume, "files/workspace/new/idea.txt"), "utf8")).toBe("fresh");
    expect(existsSync(join(volume, "files/workspace/old.txt"))).toBe(false);
    // The memory's history, private since the security audit of 2026-12-03 (#5), moves as its own area.
    const history = (gitDir: string) => Bun.spawnSync(["git", "--git-dir", gitDir, "log", "--format=%H %s"]).stdout.toString();
    expect(history(join(t.dirs.dataDir, "memory.git"))).toContain("Set up memory");
    expect(history(join(volume, "memory.git"))).toContain(history(join(t.dirs.dataDir, "memory.git")).split("\n")[0]!);
    expect(existsSync(join(volume, "files/memory/.git"))).toBe(false);
    await expect(LocalMuseClient.connect(target, readFileSync(t.app.hostTokenPath, "utf8"))).rejects.toThrow();

    // The new server linked to the relay with the same key and registration: the aid is now routed there.
    const there = await until("the new server's link", async () => {
      const st = await phoneThere.call("relay.status", {});
      return st.link === "ready" ? st : undefined;
    });
    expect(there).toMatchObject({ aid, registeredBy: "device" });
    if (relay.linked) expect(relay.linked.filter((a) => a === aid).length).toBeGreaterThanOrEqual(2);

    // The phone comes back through the relay with the pass it had: the same device, on the new server.
    if (realRelay) {
      const back = await phoneKey.connect(relay.url, aid, { pass: route.pass });
      expect(back.deviceId).toBe(phone.paired.device.id);
      expect((await back.client.call("server.info", {})).headless).toBe(true);
      const chats = (await back.client.call("chats.list", {})).chats;
      expect(chats.some((c) => c.id === main.id)).toBe(true);
      back.close();
    }

    // This Mac takes its own device there (Connect mode): a pairing link through the relay. While the move's
    // SSH access lasts, each ask (the app's Retry) gets a fresh one from the new server itself (`krewbot pair`
    // in its container), relay only (S6). Its secret is never kept in this server's database.
    const first = await t.host.call("migration.connectCredentials", {});
    const creds = await t.host.call("migration.connectCredentials", {});
    expect(readFileSync(join(root, "docker.log"), "utf8").match(/exec krewbot krewbot pair/g)?.length).toBe(2);
    expect(creds).toMatchObject({ serverId: info.serverId });
    const q = new URL(creds.link!).searchParams;
    expect(q.get("t")).not.toBe(new URL(first.link!).searchParams.get("t"));
    expect(decodePairingLink(creds.link!)).toMatchObject({ addresses: [], fingerprint: "", serverId: info.serverId });
    expect(q.get("a")).toBe(aid);
    expect(q.get("r")).toBe(relay.url);
    expect(kvGet(t.app.services.db, "migration.moved")).not.toContain(q.get("s")!);
    let mac: LocalMuseClient;
    let macDeviceId: string;
    if (realRelay) {
      const macKey = await RelayDevice.create();
      const c = await macKey.connect(relay.url, aid, { ticket: q.get("t")!, secret: q.get("s")! }, { name: "Test Mac", platform: "mac" });
      mac = c.client;
      macDeviceId = c.deviceId;
    } else {
      // The link's pairing code (spent with the ticket) works at the new server too.
      const paired = await pairDevice(target, decodePairingLink(creds.link!).code, "Test Mac", "mac");
      mac = await t.connect(target, paired.token);
      macDeviceId = paired.device.id;
    }
    const devices = (await mac.call("devices.list", {})).devices;
    expect(devices.find((d) => d.id === macDeviceId)).toMatchObject({ name: "Test Mac", platform: "mac", isHost: false });
    expect(devices.find((d) => d.isHost)).toMatchObject({ name: "This server", platform: "cli" });
    // And the new server answers for real: the agent replies there.
    const { message } = await mac.call("messages.send", { chatId: main.id, text: "hello new home" });
    const answer = await mac.waitFor(
      (e) => e.type === "message.upserted" && e.message.author === "agent" && e.message.id > message.id && e.message.status === "complete",
      90_000,
    );
    expect(answer.type).toBe("message.upserted");

    // The new server can't be reached over SSH any more: the link minted before the final copy, while it
    // lasts; then a clear error (with no link in it).
    writeFileSync(join(root, "ssh-down"), "");
    const fallback = await t.host.call("migration.connectCredentials", {});
    expect(decodePairingLink(fallback.link!).addresses).toEqual([]);
    expect(new URL(fallback.link!).searchParams.get("a")).toBe(aid);
    expect(readFileSync(join(root, "docker.log"), "utf8").match(/exec krewbot krewbot pair/g)?.length).toBe(2);
    (migration as unknown as { macPairing: { until: number } }).macPairing.until = Date.now() - 1;
    const err = await t.host.call("migration.connectCredentials", {}).then(
      () => undefined,
      (e: Error) => e.message,
    );
    expect(err).toMatch(/Connection refused.*ran out: pair this Mac from the new server/);
    expect(err).not.toContain("krewbot://");
    unlinkSync(join(root, "ssh-down"));

    // This server restarted (nothing in memory): the saved move still reaches the new server for a fresh link.
    const restarted = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      sshBin: join(FAKE_HOST, "ssh"),
      targetPort: await freePort(),
      image: "ghcr.io/krewbot-organization/krewbot:test",
      checked: () => undefined,
    });
    t.app.services.migration = restarted;
    const afterRestart = await t.host.call("migration.connectCredentials", {});
    expect(decodePairingLink(afterRestart.link!).addresses).toEqual([]);
    expect(new URL(afterRestart.link!).searchParams.get("a")).toBe(aid);
    expect(readFileSync(join(root, "docker.log"), "utf8").match(/exec krewbot krewbot pair/g)?.length).toBe(3);
    t.app.services.migration = migration;
  }, 600_000);
});
