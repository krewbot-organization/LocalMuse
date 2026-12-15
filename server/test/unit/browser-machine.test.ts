// The browser machine, the assistant's side and the agent together (design §14, browser machine): the agent runs here
// on 127.0.0.1 with a stand-in Chromium on its pipe (test/support/fake-pipe-chrome.ts), the cloud is a stand-in that
// grants it through the gateway link's messages, encrypted to the one-time key as the cloud does.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JWK } from "jose";
import { BrowserAgent } from "../../src/browser-machine/agent.ts";
import { AUTH_HEADER, signRequest } from "../../src/browser-machine/auth.ts";
import {
  BrowserMachines,
  MACHINE_LOST,
  MachineClient,
  RemoteEngine,
  type BrowserGrant,
  type BrowserMachineOptions,
} from "../../src/browser/browser-machine.ts";
import { Browsers } from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import { pendingCookies } from "../../src/browser/logins-pack.ts";
import { GatewayClock } from "../../src/core/wake-clock.ts";
import type { EventHub } from "../../src/core/events.ts";
import { encryptResult } from "../../src/move/crypto.ts";
import type { GatewayAnswer } from "../../src/relay/gateway.ts";
import { fakePipeChrome } from "../support/fake-pipe-chrome.ts";

const MIN = 60_000;
const KEY = Buffer.alloc(32, 7).toString("base64url");
const AID = "kS3hzTtvdWHqx_zO5UqrmbfwtLRPrnhKnVpPAFh7vyc";
const credit = (used = 0) => ({ usedSeconds: used, creditSeconds: 30 * 3600, capSeconds: 1800, resetsAt: 1_900_000_000 });

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "krewbot-bm-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The cloud, as far as the assistant sees it: grants (or refusals) for starts, and the idle words. */
function fakeCloud(next: () => BrowserGrant | { error: string; credit?: ReturnType<typeof credit> } | "never") {
  const calls: { kind: string; claims: Record<string, unknown> }[] = [];
  return {
    calls,
    kinds: () => calls.map((c) => `${c.kind}${c.claims.open ? `:${c.claims.open}` : ""}${"done" in c.claims ? `:${c.claims.done}` : ""}`),
    async send(kind: string, claims: Record<string, unknown> = {}): Promise<GatewayAnswer> {
      calls.push({ kind, claims });
      if (kind !== "lm-browser-start") return { ok: true, body: { state: "suspending" } };
      const g = next();
      if (g === "never") return new Promise(() => {});
      if ("error" in g) return { ok: false, error: g.error, body: g.credit ? { credit: g.credit } : {} };
      const request = crypto.randomUUID();
      return { ok: true, body: { request, box: await encryptResult(JSON.stringify(g), claims.resultKey as JWK, request) } };
    },
  };
}

async function startAgent(o: { key?: string; generation?: number; ffmpeg?: string } = {}) {
  const dir = tmp();
  const agent = new BrowserAgent({
    ...(o.ffmpeg ? { ffmpeg: o.ffmpeg, encoderInput: () => ["-f", "lavfi"] } : {}),
    identity: { aid: AID, generation: o.generation ?? 3, key: o.key ?? KEY },
    hostname: "127.0.0.1",
    port: 0,
    root: join(dir, "tmpfs"),
    chrome: fakePipeChrome(dir),
    sandbox: true,
  });
  const server = agent.start();
  cleanups.push(() => agent.stop());
  const grant: BrowserGrant = {
    address: "127.0.0.1",
    port: server.port!,
    generation: o.generation ?? 3,
    key: KEY,
    credit: credit(),
  };
  return { agent, grant, root: join(dir, "tmpfs") };
}

function machines(cloud: ReturnType<typeof fakeCloud>, o: Partial<BrowserMachineOptions> & { clock?: { t: number } } = {}) {
  const dir = tmp();
  const clock = o.clock ?? { t: 1_800_000_000_000 };
  const m = new BrowserMachines({
    file: join(dir, "browser-machine.json"),
    profileDir: join(dir, "browser"),
    scratch: join(dir, "browser-pack"),
    aid: AID,
    hosted: () => true,
    gateway: cloud,
    viewport: { width: 1280, height: 832 },
    now: () => clock.t,
    agentTimeoutMs: 1500,
    startTimeoutMs: 1500,
    reconnectMs: 1500,
    checkEveryMs: 20,
    ...o,
  });
  mkdirSync(join(dir, "browser", "Default"), { recursive: true });
  return { m, dir, clock, profile: join(dir, "browser") };
}

const read = (e: Engine) =>
  e.cdp.send<{ localStorage: string | null; persist: string | null; sess: string | null; profile: string }>("Test.read");

describe("where a new session runs", () => {
  test("on the browser machine only within 60 minutes after a throttle; past that, here, without asking", async () => {
    const { grant } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const { m, clock } = machines(cloud);
    expect(await m.open()).toBeUndefined();
    expect(cloud.calls).toHaveLength(0);
    m.throttled(clock.t);
    clock.t += 59 * MIN;
    expect(m.shouldSwitch()).toBe(true);
    const e = await m.open();
    expect(e).toBeInstanceOf(RemoteEngine);
    expect(m.shouldSwitch()).toBe(false);
    await e!.close();
    clock.t += 2 * MIN;
    expect(await m.open()).toBeUndefined();
    expect(cloud.kinds()).toEqual(["lm-browser-start:new", "lm-browser-idle:true"]);
  });

  test("never when not hosted (a Mac, a self-hosted server), nor with the credit used up", async () => {
    const cloud = fakeCloud(() => ({ error: "never asked" }));
    const notHosted = machines(cloud, { hosted: () => false });
    notHosted.m.throttled(notHosted.clock.t);
    expect(await notHosted.m.open()).toBeUndefined();
    const { m, clock } = machines(cloud);
    m.throttled(clock.t);
    m.creditUpdate(credit(30 * 3600));
    expect(m.shouldSwitch()).toBe(false);
    expect(await m.open()).toBeUndefined();
    expect(cloud.calls).toHaveLength(0);
  });

  test("not throttled right now: a refusal means here, silently, and no other try for 10 minutes", async () => {
    let answer: BrowserGrant | { error: string; credit?: ReturnType<typeof credit> } = { error: "try_later" };
    const cloud = fakeCloud(() => answer);
    const { m, clock } = machines(cloud);
    m.throttled(clock.t);
    clock.t += 2 * MIN;
    expect(await m.open()).toBeUndefined();
    expect(m.failures).toBe(1);
    clock.t += 9 * MIN;
    expect(await m.open()).toBeUndefined();
    expect(cloud.calls).toHaveLength(1);
    const { grant } = await startAgent();
    answer = grant;
    m.throttled(clock.t);
    clock.t += 2 * MIN;
    const e = await m.open();
    expect(e).toBeDefined();
    await e!.close();
  });

  test("refused for credit (no_credit, cap_reached): here until the cloud's word says some is left", async () => {
    for (const error of ["no_credit", "cap_reached"]) {
      let answer: BrowserGrant | { error: string } = { error };
      const cloud = fakeCloud(() => answer);
      const { m, clock } = machines(cloud);
      m.throttled(clock.t);
      expect(await m.open()).toBeUndefined();
      expect(m.failures).toBe(0);
      // Past the 10 minutes, still no credit: not asked again.
      clock.t += 11 * MIN;
      m.throttled(clock.t);
      expect(await m.open()).toBeUndefined();
      expect(cloud.calls).toHaveLength(1);
      // The heartbeat's answer says some is left: the next session goes over.
      const { grant } = await startAgent();
      answer = grant;
      m.creditUpdate(credit(100));
      const e = await m.open();
      expect(e).toBeInstanceOf(RemoteEngine);
      await e!.close();
    }
  });

  test("not throttled right now: no answer in time, an agent that doesn't answer, or one with another key: here, and the machine may sleep again", async () => {
    const silent = fakeCloud(() => "never");
    const a = machines(silent, { startTimeoutMs: 200 });
    a.m.throttled(a.clock.t);
    a.clock.t += 2 * MIN;
    const t0 = Date.now();
    expect(await a.m.open()).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1500);

    const { grant } = await startAgent({ key: Buffer.alloc(32, 9).toString("base64url") });
    const wrongKey = fakeCloud(() => grant);
    const b = machines(wrongKey, { agentTimeoutMs: 600 });
    b.m.throttled(b.clock.t);
    b.clock.t += 2 * MIN;
    expect(await b.m.open()).toBeUndefined();
    expect(wrongKey.kinds()).toEqual(["lm-browser-start:new", "lm-browser-idle:true"]);

    const gone = fakeCloud(() => ({ ...grant, key: KEY, port: 9 }));
    const c = machines(gone, { agentTimeoutMs: 500 });
    c.m.throttled(c.clock.t);
    c.clock.t += 2 * MIN;
    expect(await c.m.open()).toBeUndefined();
    expect(c.m.failures).toBe(1);
  });

  test("throttled right now, try_later: asked again with the same session until it comes up, never here", async () => {
    const { grant } = await startAgent();
    const answers: (BrowserGrant | { error: string } | "never")[] = [{ error: "try_later" }, "never", grant];
    const cloud = fakeCloud(() => answers.shift()!);
    const { m, clock } = machines(cloud, { startTimeoutMs: 200, retryEveryMs: 10 });
    m.throttled(clock.t);
    const e = await m.open();
    expect(e).toBeInstanceOf(RemoteEngine);
    const ids = cloud.calls.filter((c) => c.kind === "lm-browser-start").map((c) => c.claims.sessionId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    await e!.close();
  });

  test("throttled right now, still failing after the retries: no Chrome here, the action fails, the next one asks again", async () => {
    const cloud = fakeCloud(() => ({ error: "try_later" }));
    const { m, clock } = machines(cloud, { retryMs: 300, retryEveryMs: 50 });
    m.throttled(clock.t);
    let launched = 0;
    const browsers = new Browsers({
      profileDir: join(tmp(), "browser"),
      events: { publish() {} } as unknown as EventHub,
      launch: async () => {
        launched++;
        throw new Error("no Chrome here in this test");
      },
      machine: m,
    });
    await expect(browsers.openPage("chat", "https://example.com")).rejects.toThrow("browser machine didn't come up");
    const first = cloud.calls.length;
    expect(first).toBeGreaterThan(1);
    // Not the 10 minutes' lockout: the next action asks the browser machine again.
    clock.t += 30_000;
    await expect(browsers.openPage("chat", "https://example.com")).rejects.toThrow("browser machine didn't come up");
    expect(cloud.calls.length).toBeGreaterThan(first);
    expect(launched).toBe(0);
    await browsers.stop();
  });

  test("throttled right now, refused for credit: here at once", async () => {
    const cloud = fakeCloud(() => ({ error: "no_credit" }));
    const { m, clock } = machines(cloud, { retryEveryMs: 10 });
    m.throttled(clock.t);
    expect(await m.open()).toBeUndefined();
    expect(cloud.calls).toHaveLength(1);
  });
});

describe("a browser-machine session", () => {
  test("the logins go over into its memory and come back, newer, without the cache or the locks", async () => {
    const { grant, root } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const { m, clock, profile } = machines(cloud);
    writeFileSync(join(profile, "Default", "LocalStorage"), "v1");
    writeFileSync(
      join(profile, "Default", "Cookies"),
      JSON.stringify([{ name: "persist", value: "v1", domain: "localhost", path: "/", expires: 4102444800 }]),
    );
    writeFileSync(
      join(profile, "krewbot-logins.json"),
      JSON.stringify({ version: 3, cookies: [{ name: "sess", value: "v1", domain: "localhost", path: "/", session: true }] }),
    );
    m.save({ version: 3 });
    m.throttled(clock.t);
    const e = (await m.open())!;
    expect(await read(e)).toMatchObject({ localStorage: "v1", persist: "v1", sess: "v1" });
    expect((await read(e)).profile.startsWith(root)).toBe(true);
    await e.cdp.send("Test.login", { value: "v2" });
    await e.close();
    expect(readFileSync(join(profile, "Default", "LocalStorage"), "utf8")).toBe("v2");
    expect(pendingCookies(profile).find((c) => c.name === "sess")?.value).toBe("v2");
    expect(m.version).toBe(4);
    for (const f of ["SingletonLock", "Default/Cache", "Default/History"]) expect(existsSync(join(profile, f))).toBe(false);
    // Nothing left behind over there.
    await Bun.sleep(100);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a copy older than the logins here is refused", async () => {
    const { grant } = await startAgent();
    const { m, clock, profile } = machines(fakeCloud(() => grant));
    writeFileSync(join(profile, "Default", "LocalStorage"), "v1");
    m.throttled(clock.t);
    const e = (await m.open())!;
    await e.cdp.send("Test.login", { value: "v2" });
    writeFileSync(join(profile, "Default", "LocalStorage"), "newer here");
    m.save({ version: 10 });
    await e.close();
    expect(readFileSync(join(profile, "Default", "LocalStorage"), "utf8")).toBe("newer here");
    expect(m.version).toBe(10);
  });

  test("idle a minute: logins back, then the suspend asked; the next call resumes it, with what came meanwhile", async () => {
    const { grant } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const { m, clock, profile } = machines(cloud);
    m.throttled(clock.t);
    const e = (await m.open()) as RemoteEngine;
    await e.cdp.send("Test.login", { value: "v5" });
    expect(m.heartbeatClaims()).toEqual({ browser: { sessionId: e.sessionId, active: true } });
    clock.t += 61_000;
    expect(m.heartbeatClaims()).toEqual({ browser: { sessionId: e.sessionId, active: false } });
    for (let i = 0; i < 100 && !e.isSuspended; i++) await Bun.sleep(20);
    expect(e.isSuspended).toBe(true);
    expect(readFileSync(join(profile, "Default", "LocalStorage"), "utf8")).toBe("v5");
    expect(cloud.kinds()).toEqual(["lm-browser-start:new", "lm-browser-idle:false"]);
    const events: unknown[] = [];
    e.cdp.on("Test.event", (p) => events.push(p));
    expect(await e.cdp.send("Test.emit", { n: 1 })).toEqual({});
    for (let i = 0; i < 50 && !events.length; i++) await Bun.sleep(20);
    expect(events).toEqual([{ n: 1 }]);
    expect(cloud.kinds()).toEqual(["lm-browser-start:new", "lm-browser-idle:false", "lm-browser-start:resume"]);
    await e.close();
  });

  test("a dropped connection (the assistant suspended) is reopened; a call in flight still gets its answer", async () => {
    const { agent, grant } = await startAgent();
    const { m, clock } = machines(fakeCloud(() => grant));
    m.throttled(clock.t);
    const e = (await m.open())!;
    const late = e.cdp.send("Test.late", { ms: 300 });
    await Bun.sleep(50);
    // Every socket the agent has, closed under the assistant.
    (agent as unknown as { session: { ws?: { close(): void } } }).session.ws?.close();
    expect(await late).toEqual({ late: true });
    expect((await read(e)).localStorage).toBeNull();
    await e.close();
  });

  test("the browser machine lost mid-session: the agent gets a clear error, the next session (not throttled now) runs here", async () => {
    const { agent, grant } = await startAgent();
    const { m, clock } = machines(fakeCloud(() => grant));
    m.throttled(clock.t);
    const e = (await m.open())!;
    let closed = false;
    e.onClose(() => (closed = true));
    await agent.server!.stop(true);
    (agent as unknown as { session: { ws?: { close(): void } } }).session.ws?.close();
    const err = await e.cdp.send("Test.read").catch((x: Error) => x);
    expect(String(err)).toContain(MACHINE_LOST);
    expect(closed).toBe(true);
    expect(m.remote).toBeUndefined();
    // No longer throttled right now: the next session runs here (throttled now, it would ask again).
    clock.t += 2 * MIN;
    expect(await m.open()).toBeUndefined();
  });

  test("credit and its 30 more minutes used up: the session ends with its logins pulled", async () => {
    const { grant } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const { m, clock, profile } = machines(cloud);
    m.throttled(clock.t);
    const e = (await m.open())!;
    await e.cdp.send("Test.login", { value: "v7" });
    let closed = false;
    e.onClose(() => (closed = true));
    m.creditUpdate(credit(30 * 3600 + 1800));
    for (let i = 0; i < 100 && !closed; i++) await Bun.sleep(20);
    expect(closed).toBe(true);
    expect(readFileSync(join(profile, "Default", "LocalStorage"), "utf8")).toBe("v7");
    expect(String(await e.cdp.send("Test.read").catch((x: Error) => x))).toContain("Browser credit used up");
    expect(await m.open()).toBeUndefined();
  });

  test("a session left open by an earlier run of the server: its logins taken, it's closed, then the new one", async () => {
    const { grant } = await startAgent();
    const first = machines(fakeCloud(() => grant));
    first.m.throttled(first.clock.t);
    const old = (await first.m.open())!;
    await old.cdp.send("Test.login", { value: "from-before" });
    // The server restarts with the same volume (its file and profile): the old engine is simply gone.
    const again = new BrowserMachines({ ...first.m.o });
    const e = (await again.open())!;
    expect((await read(e)).localStorage).toBe("from-before");
    expect(readFileSync(join(first.profile, "Default", "LocalStorage"), "utf8")).toBe("from-before");
    await e.close();
  });

  test("logins changed here since the session started (a local session meanwhile): its copy never overwrites them", async () => {
    const { grant } = await startAgent();
    const first = machines(fakeCloud(() => grant));
    writeFileSync(join(first.profile, "Default", "LocalStorage"), "v1");
    first.m.throttled(first.clock.t);
    const old = (await first.m.open())!;
    await old.cdp.send("Test.login", { value: "over there" });
    // The server lost that session; a local one then changed the logins here.
    writeFileSync(join(first.profile, "Default", "LocalStorage"), "newer here");
    first.m.save({ version: first.m.version + 1 });
    const again = new BrowserMachines({ ...first.m.o });
    const e = (await again.open())!;
    expect(readFileSync(join(first.profile, "Default", "LocalStorage"), "utf8")).toBe("newer here");
    expect((await read(e)).localStorage).toBe("newer here");
    await e.close();
  });

  test("the key check: unsigned, another key, a replay or a stale time are refused", async () => {
    const { grant } = await startAgent();
    const base = `http://127.0.0.1:${grant.port}`;
    expect((await fetch(`${base}/v1/health`)).status).toBe(403);
    const other = { aid: AID, generation: 3, key: Buffer.alloc(32, 1).toString("base64url") };
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: signRequest(other, "GET", "/v1/health") } })).status).toBe(403);
    const mine = { aid: AID, generation: 3, key: KEY };
    const h = signRequest(mine, "GET", "/v1/health");
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: h } })).status).toBe(200);
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: h } })).status).toBe(403);
    const old = signRequest(mine, "GET", "/v1/health", Date.now() - 120_000);
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: old } })).status).toBe(403);
    const wrongGeneration = signRequest({ ...mine, generation: 2 }, "GET", "/v1/health");
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: wrongGeneration } })).status).toBe(403);
    const otherPath = signRequest(mine, "GET", "/v1/logins");
    expect((await fetch(`${base}/v1/health`, { headers: { [AUTH_HEADER]: otherPath } })).status).toBe(403);
    expect((await MachineClient.of(AID, grant).health()).generation).toBe(3);
  });
});

/** A stand-in ffmpeg: logs its arguments, then writes an FLV with a key frame and `frames` more, and waits. */
function fakeFfmpeg(frames: number): { exe: string; runs: () => string[] } {
  const dir = tmp();
  const tag = (data: Buffer) => {
    const h = Buffer.alloc(11);
    h[0] = 9;
    h.writeUIntBE(data.length, 1, 3);
    const prev = Buffer.alloc(4);
    prev.writeUInt32BE(11 + data.length);
    return Buffer.concat([h, data, prev]);
  };
  const sps = Buffer.from([0x67, 1, 2]);
  const pps = Buffer.from([0x68, 3]);
  const config = Buffer.concat([
    Buffer.from([0x17, 0, 0, 0, 0, 1, 0x42, 0, 0x1e, 0xff, 0xe1, 0, sps.length]),
    sps,
    Buffer.from([1, 0, pps.length]),
    pps,
  ]);
  const frame = (key: boolean) => {
    const nal = Buffer.from([key ? 0x65 : 0x41, 9, 9]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(nal.length);
    return Buffer.concat([Buffer.from([key ? 0x17 : 0x27, 1, 0, 0, 0]), len, nal]);
  };
  const flv = Buffer.concat([
    Buffer.from("FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00", "latin1"),
    tag(config),
    tag(frame(true)),
    ...Array.from({ length: frames }, () => tag(frame(false))),
  ]);
  writeFileSync(join(dir, "out.flv"), flv);
  writeFileSync(join(dir, "ffmpeg"), `#!/bin/sh\necho "$*" >> "${dir}/runs"\ncat "${dir}/out.flv"\nexec sleep 600\n`);
  Bun.spawnSync(["chmod", "755", join(dir, "ffmpeg")]);
  return {
    exe: join(dir, "ffmpeg"),
    runs: () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n") : []),
  };
}

describe("the live view of a browser-machine session", () => {
  test("encoded over there, its frames forwarded to the device's track here; a key frame or another rate restarts it there", async () => {
    const ff = fakeFfmpeg(4);
    const { grant } = await startAgent({ ffmpeg: ff.exe });
    const { m, clock } = machines(fakeCloud(() => grant));
    m.throttled(clock.t);
    const e = (await m.open()) as RemoteEngine;
    const frames: Buffer[][] = [];
    let changed = 0;
    const track = {
      open: true,
      packets: 0,
      onFeedback: undefined as ((f: { keyframe: true } | { nacked: number }) => void) | undefined,
      sendFrame: (n: Buffer[]) => void frames.push(n),
    };
    const s = e.screenVideo.stream({ x: 0, y: 100, width: 1280, height: 824 }, 640, track as never, () => changed++);
    expect(s).toMatchObject({ width: 640, height: 412 });
    for (let i = 0; i < 100 && frames.length < 5; i++) await Bun.sleep(20);
    expect(frames).toHaveLength(5);
    // The key frame carries the stream's parameters first, as the local encoder's do.
    expect(frames[0]!.map((n) => n[0])).toEqual([0x67, 0x68, 0x65]);
    expect(changed).toBe(4);
    expect(ff.runs()[0]).toContain("-b:v 1500k");
    expect(m.heartbeatClaims()).toMatchObject({ browser: { active: true } });
    clock.t += 120_000;
    // Watched: active, never suspended for idleness.
    expect(e.active()).toBe(true);
    await Bun.sleep(100);
    expect(e.isSuspended).toBe(false);
    track.onFeedback!({ keyframe: true });
    for (let i = 0; i < 100 && ff.runs().length < 2; i++) await Bun.sleep(20);
    expect(ff.runs()).toHaveLength(2);
    s.stop();
    clock.t += 120_000;
    expect(e.active()).toBe(false);
    await e.close();
  });

  test("the picture keeps moving after the encoder restarts over there (a key frame the device asked for)", async () => {
    const ff = fakeFfmpeg(4);
    const { grant } = await startAgent({ ffmpeg: ff.exe });
    const { m, clock } = machines(fakeCloud(() => grant));
    m.throttled(clock.t);
    const e = (await m.open()) as RemoteEngine;
    const frames: Buffer[][] = [];
    let changed = 0;
    const track = {
      open: true,
      packets: 0,
      onFeedback: undefined as ((f: { keyframe: true } | { nacked: number }) => void) | undefined,
      sendFrame: (n: Buffer[]) => void frames.push(n),
    };
    const s = e.screenVideo.stream({ x: 0, y: 100, width: 1280, height: 824 }, 640, track as never, () => changed++);
    for (let i = 0; i < 100 && frames.length < 5; i++) await Bun.sleep(20);
    expect(frames).toHaveLength(5);
    track.onFeedback!({ keyframe: true });
    // The new run's FLV (its own file header) comes on the same socket: its key frame and frames reach the track.
    for (let i = 0; i < 150 && frames.length < 10; i++) await Bun.sleep(20);
    expect(ff.runs()).toHaveLength(2);
    expect(frames).toHaveLength(10);
    expect(frames[5]!.map((n) => n[0])).toEqual([0x67, 0x68, 0x65]);
    // Each run's first frame is the whole picture, not a change.
    expect(changed).toBe(8);
    s.stop();
    await e.close();
  });
});

describe("the assistant going to sleep", () => {
  test("after goodnight, the logins come back and the browser machine's suspend is asked, before the hand-over", async () => {
    const { grant } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const order: string[] = [];
    const { m, clock, profile } = machines(cloud, {
      idleMs: 3_600_000,
      gateway: { send: (kind, claims) => (order.push(kind), cloud.send(kind, claims)) },
    });
    m.throttled(clock.t);
    const e = (await m.open())!;
    await e.cdp.send("Test.login", { value: "v9" });
    order.length = 0;
    const gateway = {
      stopped: undefined,
      send: async (kind: string, claims: Record<string, unknown> = {}) => {
        order.push(kind);
        return kind === "lm-idle" ? { ok: true as const, body: {} } : cloud.send(kind, claims);
      },
    };
    const clockObj = new GatewayClock({
      gateway: gateway as never,
      link: { start() {}, stop: () => void order.push("link stop") },
      goodnight: async () => void order.push("goodnight"),
      beforeSleep: async () => {
        await m.beforeSleep();
        order.push(`logins ${readFileSync(join(profile, "Default", "LocalStorage"), "utf8")}`);
      },
      heartbeatClaims: () => m.heartbeatClaims(),
      flush: async () => void order.push("flush"),
      idleMs: () => 50,
      emptyMs: 50,
      heartbeatMs: 10,
    });
    clockObj.start();
    for (let i = 0; i < 200 && !order.includes("lm-idle"); i++) await Bun.sleep(10);
    clockObj.stop();
    const at = (k: string) => order.indexOf(k);
    expect(order.find((k) => k === "lm-heartbeat")).toBe("lm-heartbeat");
    expect(at("goodnight")).toBeLessThan(at("lm-browser-idle"));
    expect(at("lm-browser-idle")).toBeLessThan(at("logins v9"));
    expect(at("logins v9")).toBeLessThan(at("flush"));
    expect(at("flush")).toBeLessThan(at("lm-idle"));
    expect(cloud.calls.find((c) => c.kind === "lm-heartbeat")?.claims.browser).toMatchObject({ sessionId: (e as RemoteEngine).sessionId });
    await e.close();
  });
});

describe("the assistant going to sleep with the browser in use", () => {
  test("activity during the logins' pull (a live view): still marked suspended and the cloud told", async () => {
    const { grant } = await startAgent();
    const cloud = fakeCloud(() => grant);
    const opened: { engine?: RemoteEngine } = {};
    const clock = { t: 1_800_000_000_000 };
    const { m } = machines(cloud, {
      clock,
      fetch: (async (url: string, init: RequestInit) => {
        const r = await fetch(url, init);
        if (String(url).endsWith("/v1/logins")) {
          clock.t += 1000;
          opened.engine?.touch();
        }
        return r;
      }) as typeof fetch,
    });
    m.throttled(clock.t);
    const engine = (opened.engine = (await m.open()) as RemoteEngine);
    await m.beforeSleep();
    expect(engine.isSuspended).toBe(true);
    expect(cloud.kinds()).toEqual(["lm-browser-start:new", "lm-browser-idle:false"]);
    await engine.close();
  });
});

describe("the browsers' one choice per session", () => {
  function fakeEngine(name: string, closed: string[]): Engine {
    const handlers: (() => void)[] = [];
    return {
      cdp: { send: async () => ({}), close() {}, closed: false } as never,
      newTab: async () =>
        ({ on() {}, goto: async () => {}, title: async () => name, url: () => `about:${name}`, close: async () => {} }) as never,
      setCookies: async () => {},
      close: async () => void closed.push(name),
      onClose: (fn) => void handlers.push(fn),
    };
  }

  test("after throttling, switch on the next open without waiting for a sweep or interrupting an open page", async () => {
    const asked: string[] = [];
    const closed: string[] = [];
    let throttled = false;
    const browsers = new Browsers({
      profileDir: join(tmp(), "browser"),
      events: { publish() {} } as unknown as EventHub,
      launch: async () => fakeEngine("local", closed),
      machine: {
        open: async () => {
          asked.push(throttled ? "remote" : "local");
          return throttled ? fakeEngine("remote", closed) : undefined;
        },
        shouldSwitch: () => throttled,
        local: (e) => e,
      },
    });
    const a = await browsers.openPage("chat", "https://example.com");
    throttled = true;
    const b = await browsers.openPage("chat", "https://example.org");
    expect(await a.page.title()).toBe("local");
    expect(await b.page.title()).toBe("local");
    expect(asked).toEqual(["local"]);
    await browsers.close(a.id);
    await browsers.close(b.id);
    const c = await browsers.openPage("chat", "https://example.net");
    expect(closed).toEqual(["local"]);
    expect(await c.page.title()).toBe("remote");
    expect(asked).toEqual(["local", "remote"]);
    await browsers.stop();
  });

  test("the person's own Chrome never goes anywhere", async () => {
    let asked = 0;
    const browsers = new Browsers({
      profileDir: join(tmp(), "browser"),
      events: { publish() {} } as unknown as EventHub,
      engine: () => "your-chrome",
      launch: async () => fakeEngine("theirs", []),
      machine: { open: async () => (asked++, undefined), local: (e) => e },
    });
    await browsers.openPage("chat", "https://example.com");
    expect(asked).toBe(0);
    await browsers.stop();
  });
});

describe("a local session on a hosted assistant", () => {
  test("sets the cookies a browser-machine session left, once; keeps its cookies and bumps the logins' version when it ends", async () => {
    const { m, profile } = machines(fakeCloud(() => ({ error: "x" })));
    writeFileSync(
      join(profile, "krewbot-logins.json"),
      JSON.stringify({ version: 4, cookies: [{ name: "sess", value: "v4", domain: "localhost", path: "/", session: true }] }),
    );
    const sent: unknown[] = [];
    let onClose: (() => void) | undefined;
    const raw: Engine = {
      cdp: {
        send: async (method: string, params: unknown) => {
          sent.push({ method, params });
          if (method === "Storage.getCookies")
            return {
              cookies: [
                { name: "sess", value: "v5", domain: "localhost", path: "/", session: true },
                { name: "persist", value: "p", domain: "localhost", path: "/", session: false },
              ],
            };
        },
      } as never,
      newTab: async () => ({}) as never,
      setCookies: async () => {},
      close: async () => {},
      onClose: (fn) => void (onClose = fn),
    };
    const e = m.local(raw);
    await e.newTab(() => []);
    expect(sent).toEqual([
      { method: "Storage.setCookies", params: { cookies: [{ name: "sess", value: "v4", domain: "localhost", path: "/" }] } },
    ]);
    expect(existsSync(join(profile, "krewbot-logins.json"))).toBe(false);
    const before = m.version;
    await e.close();
    onClose?.();
    expect(m.version).toBe(before + 1);
    // Its session cookies outlive its Chromium: they go with the logins to the next session, wherever it runs.
    expect(pendingCookies(profile).map((c) => `${c.name}=${c.value}`)).toEqual(["sess=v5", "persist=p"]);
  });
});
