// The browser's memory cap and the memory watchdog (a 2 GB hosted assistant, 2026-12-04 and 2026-12-20: Chrome grew to
// 1.68 GB, the machine thrashed, the server stalled for minutes and the apps showed no chats). Chrome runs in a memory
// cgroup of the machine's memory less 800 MB (container/browser-cgroup.sh); a machine still thrashing for 30 s closes
// its least recently used browser, and the agent is told why when it uses it next.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Browsers, CRASHED, LOW_MEMORY } from "../../src/browser/browsers.ts";
import { browserCgroup, type Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";
import { lowPriority } from "../../src/core/low-priority.ts";
import { availableKb, fullAvg10, MemoryWatchdog, PRESSURE_FULL, SUSTAINED_MS } from "../../src/core/memory-watchdog.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-memory-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const SCRIPT = resolve(import.meta.dir, "../../../container/browser-cgroup.sh");

function cgroupRoot(name: string, memTotalKb: number) {
  const mem = join(dir, name, "memory");
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, "memory.limit_in_bytes"), "9223372036854771712\n");
  const meminfo = join(dir, name, "meminfo");
  writeFileSync(meminfo, `MemTotal:       ${memTotalKb} kB\nMemFree:          76000 kB\n`);
  const r = Bun.spawnSync(["sh", SCRIPT, "nobody"], { env: { CGROUP_MEMORY: mem, MEMINFO: meminfo, PATH: process.env.PATH! } });
  return { mem, out: r.stdout.toString().trim(), code: r.exitCode };
}

test("the cap is the machine's memory less 800 MB: 1.2 / 3.2 / 7.2 GB on the 2 / 4 / 8 GB tiers", () => {
  for (const [gb, mb] of [
    [2, 1248],
    [4, 3296],
    [8, 7392],
  ] as const) {
    const { mem, out, code } = cgroupRoot(`tier${gb}`, gb * 1024 * 1024);
    expect(code).toBe(0);
    expect(out).toBe(`browser memory cap: ${mb} MB`);
    expect(readFileSync(join(mem, "krewbot-browser", "memory.limit_in_bytes"), "utf8").trim()).toBe(String(mb * 1024 * 1024));
  }
  // A Fly 2 GB machine reports 1970 MB.
  expect(cgroupRoot("fly2", 1970 * 1024).out).toBe("browser memory cap: 1170 MB");
});

test("no v1 memory cgroup, or too little memory: no cap, and the server still starts", () => {
  const r = Bun.spawnSync(["sh", SCRIPT], { env: { CGROUP_MEMORY: join(dir, "none"), PATH: process.env.PATH! } });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toContain("browser memory cap: none");
  const small = cgroupRoot("small", 900 * 1024);
  expect(small.code).toBe(0);
  expect(small.out).toContain("browser memory cap: none");
  expect(existsSync(join(small.mem, "krewbot-browser"))).toBe(false);
});

test.skipIf(process.platform !== "linux")("Chrome joins the cgroup before it starts anything; without one it starts uncapped", async () => {
  const procs = join(dir, "cgroup.procs");
  writeFileSync(procs, "");
  expect(browserCgroup(procs)).toBe(procs);
  expect(browserCgroup(join(dir, "missing", "cgroup.procs"))).toBeUndefined();
  // The started command's own pid (sh execs into it) is what's written: everything it starts inherits the cgroup.
  const p = Bun.spawn(lowPriority(["sh", "-c", 'echo "$$"'], "linux", 0, procs), { stdout: "pipe" });
  const pid = (await new Response(p.stdout).text()).trim();
  expect(await p.exited).toBe(0);
  expect(readFileSync(procs, "utf8").trim()).toBe(pid);
  const q = Bun.spawn(lowPriority(["echo", "ran"], "linux", 0, join(dir, "missing", "cgroup.procs")), { stdout: "pipe" });
  expect((await new Response(q.stdout).text()).trim()).toBe("ran");
});

test("the watchdog acts after 30 s at 20% 'full' or more, then waits 30 s again; a calm reading resets it", async () => {
  expect(fullAvg10("some avg10=53.92 avg60=59.03 avg300=55.59 total=7\nfull avg10=50.75 avg60=56.17 avg300=52.38 total=6\n")).toBe(50.75);
  expect(availableKb("MemTotal:        2018272 kB\nMemFree:           76000 kB\nMemAvailable:     292864 kB\n")).toBe(292864);
  let full = 0;
  let now = 0;
  let relieved = 0;
  const w = new MemoryWatchdog({
    read: () => `some avg10=${full} avg60=0 avg300=0 total=0\nfull avg10=${full} avg60=0 avg300=0 total=0\n`,
    now: () => now,
    relieve: async () => (++relieved, true),
  });
  const at = async (t: number, f: number) => {
    now = t;
    full = f;
    await w.check();
  };
  await at(0, PRESSURE_FULL - 1);
  await at(10_000, PRESSURE_FULL);
  await at(30_000, 50);
  expect(relieved).toBe(0); // 20 s of thrashing
  await at(40_000, 50);
  expect(relieved).toBe(1);
  expect(w.heartbeatClaims()).toEqual({ memoryPressure: true });
  expect(w.heartbeatClaims()).toEqual({}); // once
  await at(60_000, 50);
  expect(relieved).toBe(1); // waits SUSTAINED_MS after acting
  await at(40_000 + SUSTAINED_MS, 50);
  expect(relieved).toBe(2);
  await at(80_000, 1); // calm
  await at(100_000, 50);
  await at(120_000, 50);
  expect(relieved).toBe(2);
  // Nothing to close: no claim.
  const idle = new MemoryWatchdog({
    read: () => "full avg10=90.00 avg60=0 avg300=0 total=0\n",
    now: () => now,
    relieve: async () => false,
  });
  now = 0;
  await idle.check();
  now = SUSTAINED_MS;
  await idle.check();
  expect(idle.heartbeatClaims()).toEqual({});
});

const events = { publish() {} } as unknown as EventHub;

/** Pages that can crash; an engine whose close can be fired. */
function crashable() {
  const pages: { crash(): void }[] = [];
  let engineClose: (() => void) | undefined;
  const cdp = { close() {} } as unknown as Engine["cdp"];
  const engine: Engine = {
    cdp,
    newTab: async () => {
      const handlers: (() => void)[] = [];
      const tab = {
        cdp,
        crashed: false,
        close: async () => handlers.forEach((h) => h()),
        on: (ev: string, h: () => void) => ev === "close" && handlers.push(h),
        goto: async () => {},
        title: async () => "",
        url: () => "about:blank",
      };
      pages.push({ crash: () => ((tab.crashed = true), handlers.forEach((h) => h())) });
      return tab as unknown as Tab;
    },
    setCookies: async () => {},
    close: async () => {},
    onClose: (fn) => void (engineClose = fn),
  };
  return { engine, pages, killEngine: () => engineClose?.() };
}

test("low on memory: the least recently used browser not taken over closes, and the agent is told why when it uses it", async () => {
  let now = 1000;
  const { engine } = crashable();
  const b = new Browsers({ profileDir: join(dir, "p1"), events, hosted: () => true, launch: async () => engine, now: () => now });
  const old = (await b.openPage("a", "about:blank")).id;
  now = 2000;
  const recent = (await b.openPage("b", "about:blank")).id;
  b.setTakenOver(old, true);
  // The older one is the user's right now: the other closes.
  expect((await b.closeForMemory())?.id).toBe(recent);
  expect(() => b.forAgent(recent, "b")).toThrow(`Browser ${recent} was closed: ${LOW_MEMORY}.`);
  // Only one the user has: nothing closes.
  expect(await b.closeForMemory()).toBeUndefined();
  b.setTakenOver(old, false);
  expect((await b.closeForMemory())?.id).toBe(old);
});

test("a crashed page, or Chrome killed under it, tells the agent it most likely ran out of memory", async () => {
  const { engine, pages, killEngine } = crashable();
  const b = new Browsers({ profileDir: join(dir, "p2"), events, hosted: () => true, launch: async () => engine });
  const one = (await b.openPage("a", "about:blank")).id;
  const two = (await b.openPage("b", "about:blank")).id;
  pages[0]!.crash();
  expect(() => b.forAgent(one, "a")).toThrow(`Browser ${one} was closed: ${CRASHED}.`);
  killEngine();
  expect(() => b.forAgent(two, "b")).toThrow(`Browser ${two} was closed: ${CRASHED}.`);
  // One the agent closed itself is just gone (the usual answer).
  const three = (await b.openPage("a", "about:blank")).id;
  await b.close(three);
  expect(() => b.forAgent(three, "a")).toThrow(`There's no browser ${three} in this chat`);
});
