// The assistant's side of the browser-machine end-to-end test (run.sh): runs inside the "assistant" container as
// the server's user, with the server's real browser code (Browsers, BrowserMachines, the gateway envelope, the throttle
// meter, the logins pack) driving real Chromium, here and on the "browser machine" container. Each check prints one
// JSON line {ok, name, ...}; the run exits non-zero if any failed. Usage: bun driver.js <data|failover|behaviour>
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BrowserMachines,
  MACHINE_LOST,
  type RemoteEngine,
} from "../../server/src/browser/browser-machine.ts";
import { Browsers, VIEWPORT } from "../../server/src/browser/browsers.ts";
import { takePack } from "../../server/src/browser/logins-pack.ts";
import type { Tab } from "../../server/src/browser/tab.ts";
import type { EventHub } from "../../server/src/core/events.ts";
import { ThrottleMeter } from "../../server/src/core/throttle.ts";
import { Gateway } from "../../server/src/relay/gateway.ts";
import { generateIdentity } from "../../server/src/relay/signed.ts";
import { netdAllow } from "../../server/src/browser/browser-machine.ts";

const CLOUD = process.env.CLOUD!;
const SITE = "http://localhost:8765";
const DATA = "/data/e2e";
const OFFSET_FILE = join(DATA, "offset");
const MIN = 60_000;
let failed = 0;

mkdirSync(DATA, { recursive: true });
let offset = Number(
  (() => {
    try {
      return readFileSync(OFFSET_FILE, "utf8");
    } catch {
      return "0";
    }
  })(),
);
const now = () => Date.now() + offset;
const advance = (ms: number) => {
  offset += ms;
  writeFileSync(OFFSET_FILE, String(offset));
};

function check(
  name: string,
  ok: boolean,
  detail: Record<string, unknown> = {},
) {
  if (!ok) failed++;
  console.log(JSON.stringify({ ok, name, ...detail }));
}

const cloud = async <T = any>(path: string, body?: unknown): Promise<T> =>
  (
    await fetch(
      CLOUD + path,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    )
  ).json() as Promise<T>;
const cloudLog = async (since: number) =>
  (
    await cloud<
      { at: number; kind: string; claims: Record<string, unknown> }[]
    >("/test/log")
  ).filter((e) => e.at >= since);

const identity = await generateIdentity();

/** A server's browser side, on its own state folder. */
function world(name: string, o: { idleMs?: number } = {}) {
  const dir = join(DATA, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const gateway = new Gateway({ identity, url: () => CLOUD, generation: 1 });
  const machines = new BrowserMachines({
    file: join(dir, "browser-machine.json"),
    profileDir: join(dir, "browser"),
    scratch: join(dir, "browser-pack"),
    aid: process.env.AID ?? identity.id,
    hosted: () => true,
    gateway,
    allowAddress: (a) => netdAllow(a),
    viewport: VIEWPORT,
    now,
    ...(o.idleMs ? { idleMs: o.idleMs } : {}),
  });
  const browsers = new Browsers({
    profileDir: join(dir, "browser"),
    events: { publish() {} } as unknown as EventHub,
    engine: () => "chrome",
    chromeSandbox: false,
    hosted: () => true,
    machine: machines,
    now,
  });
  const stat = join(dir, "stat");
  const meter = new ThrottleMeter({
    statFile: () => stat,
    onThrottled: (at) => machines.throttled(at),
    now,
  });
  /** The test seam for steal: two looks at a stat file, the second with 40% of the time stolen. */
  const throttle = () => {
    writeFileSync(stat, "cpu  0 0 0 0 0 0 0 0 0 0\n");
    meter.sample();
    writeFileSync(stat, "cpu  600 0 0 0 0 0 0 400 0 0\n");
    return meter.sample();
  };
  return { dir, machines, browsers, throttle, profile: join(dir, "browser") };
}
type World = ReturnType<typeof world>;

async function waitTitle(page: Tab, title: string, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(200))
    if ((await page.title().catch(() => "")) === title) return true;
  return false;
}

async function login(w: World, v: string) {
  const { id, page } = await w.browsers.openPage(
    "chat",
    `${SITE}/login?v=${v}`,
  );
  const ok = await waitTitle(page, "done");
  await w.browsers.close(id);
  return ok;
}

async function status(w: World) {
  const { id, page } = await w.browsers.openPage("chat", `${SITE}/status`);
  let title = "";
  for (
    const end = Date.now() + 30_000;
    Date.now() < end && !title.startsWith("status:");
    await Bun.sleep(200)
  )
    title = await page.title().catch(() => "");
  await w.browsers.close(id);
  // The page's own world isn't the agent's: the site puts what it sees in its title.
  return title.startsWith("status:")
    ? (JSON.parse(title.slice("status:".length)) as {
        persist: string | null;
        sess: string | null;
        localStorage: string | null;
        indexedDB: string | null;
      })
    : null;
}

const all = (r: unknown, v: string) =>
  JSON.stringify(r) ===
  JSON.stringify({ persist: v, sess: v, localStorage: v, indexedDB: v });

/** The session ends: its pages close and the engine stops (as the browsers' idle sweep does). */
async function endSession(w: World) {
  for (const b of w.browsers.list()) await w.browsers.close(b.id);
  await (w.browsers as unknown as { sweepIdle(): Promise<void> }).sweepIdle();
}

const where = (w: World) => (w.machines.remote ? "browser machine" : "local");
const token = () => `t${Math.random().toString(36).slice(2, 10)}`;
const grep = (t: string) => cloud<{ files: string[] }>(`/test/grep?token=${t}`);

async function data() {
  const w = world("data");
  const t1 = token();
  check(
    "local: no login yet",
    JSON.stringify(await status(w)) ===
      JSON.stringify({
        persist: null,
        sess: null,
        localStorage: null,
        indexedDB: null,
      }),
  );
  await login(w, t1);
  const s1 = await status(w);
  check("local: logged in three ways", all(s1, t1), {
    where: where(w),
    status: s1,
  });
  await endSession(w);

  w.throttle();
  const s2 = await status(w);
  check(
    "throttled: the next session runs on the browser machine",
    where(w) === "browser machine",
  );
  check(
    "local → browser machine: all three logins there (session cookie included)",
    all(s2, t1),
    { status: s2 },
  );
  const inMemory = await grep(t1);
  check(
    "over there the logins are only in its memory (tmpfs)",
    inMemory.files.length > 0 &&
      inMemory.files.every((f) => f.startsWith("/run/browser-profile/")),
    inMemory,
  );
  // A copy pulled now, kept to try later: by then it's stale.
  const r = await (w.machines.remote as RemoteEngine).client.request(
    "GET",
    "/v1/logins",
  );
  const stale = join(DATA, "stale.tar");
  await Bun.write(stale, await r.arrayBuffer());
  const t2 = token();
  await login(w, t2);
  check("browser machine: renewed", all(await status(w), t2));
  await endSession(w);
  const disk = await grep(t2);
  check(
    "nothing of the logins on the browser machine's disk, and its memory wiped",
    disk.files.length === 0,
    disk,
  );

  advance(61 * MIN);
  const s3 = await status(w);
  check(
    "61 minutes after the throttle: the next session runs here",
    where(w) === "local",
  );
  check(
    "browser machine → local: all three logins back (session cookie included)",
    all(s3, t2),
    { status: s3 },
  );
  const before = readFileSync(join(w.profile, "Default", "Cookies"));
  const t = await takePack(
    Bun.file(stale).stream(),
    w.profile,
    w.machines.version,
    join(w.dir, "stale-in"),
  );
  check(
    "a stale copy is refused, the profile unchanged",
    !t.taken &&
      Buffer.compare(
        before,
        readFileSync(join(w.profile, "Default", "Cookies")),
      ) === 0,
    t,
  );
  await endSession(w);
}

async function failover() {
  const w = world("failover");
  w.throttle();
  await cloud("/test/mode", { kind: "refuse", error: "not available yet" });
  let since = Date.now();
  const s = await status(w);
  check(
    "start refused: the session runs here, silently",
    where(w) === "local" && s !== null && !("error" in (s as object)),
    { failures: w.machines.failures },
  );
  await endSession(w);
  await cloud("/test/mode", { kind: "grant" });
  advance(9 * MIN);
  w.throttle();
  await status(w);
  const asked = (await cloudLog(since)).filter(
    (e) => e.kind === "browser-start",
  ).length;
  check(
    "within 10 minutes of a failure: here again, without asking",
    where(w) === "local" && asked === 1,
    { asked },
  );
  await endSession(w);
  advance(2 * MIN);
  w.throttle();
  await status(w);
  check(
    "after 10 minutes: asked again and on the browser machine",
    where(w) === "browser machine",
  );
  await endSession(w);

  // Refused for credit: here, and not asked again (past the 10 minutes too) until the cloud says some is left.
  await cloud("/test/mode", { kind: "refuse", error: "no_credit" });
  advance(11 * MIN);
  w.throttle();
  since = Date.now();
  await status(w);
  await endSession(w);
  advance(11 * MIN);
  w.throttle();
  await status(w);
  check(
    "no credit: here, asked once, not again after 10 minutes",
    where(w) === "local" &&
      (await cloudLog(since)).filter((e) => e.kind === "browser-start")
        .length === 1,
  );
  await endSession(w);
  await cloud("/test/mode", { kind: "grant" });
  w.machines.creditUpdate({
    usedSeconds: 60,
    creditSeconds: 30 * 3600,
    capSeconds: 1800,
    resetsAt: Math.floor(Date.now() / 1000) + 86_400,
  });
  await status(w);
  check(
    "credit again (the heartbeat's answer): on the browser machine",
    where(w) === "browser machine",
  );
  await endSession(w);

  await cloud("/test/mode", { kind: "grant-other", address: "fdaa:77::99" });
  advance(11 * MIN);
  w.throttle();
  since = Date.now();
  const t0 = Date.now();
  await status(w);
  check(
    "browser machine unreachable: here, after the agent's 15 s",
    where(w) === "local" && Date.now() - t0 < 40_000,
    { ms: Date.now() - t0 },
  );
  await endSession(w);
  advance(5 * MIN);
  w.throttle();
  await status(w);
  check(
    "…and the 10-minute backoff holds",
    where(w) === "local" &&
      (await cloudLog(since)).filter((e) => e.kind === "browser-start")
        .length === 1,
  );
  await endSession(w);

  await cloud("/test/mode", {
    kind: "grant-other",
    key: Buffer.alloc(32, 3).toString("base64url"),
  });
  advance(11 * MIN);
  w.throttle();
  await status(w);
  check(
    "another key: refused by the browser machine, the session runs here",
    where(w) === "local",
  );
  await endSession(w);

  await cloud("/test/mode", { kind: "grant" });
  advance(11 * MIN);
  w.throttle();
  const { id, page } = await w.browsers.openPage("chat", `${SITE}/held`);
  check(
    "on the browser machine for the next test",
    where(w) === "browser machine",
  );
  await cloud("/test/kill-browser");
  const t1 = Date.now();
  const err = await page
    .evaluate(() => document.title)
    .then(
      () => "",
      (e: Error) => e.message,
    );
  check(
    "browser machine lost mid-session: the agent gets a clear error",
    err.includes(MACHINE_LOST),
    { error: err, ms: Date.now() - t1 },
  );
  check("…and the browser is gone", !w.browsers.get(id));
  await cloud("/test/start-browser");
  await status(w);
  check("the next session runs here", where(w) === "local");
  await endSession(w);

  // The assistant suspended while a page waits on the person (an approval): the page is still there after.
  const h = world("held", { idleMs: 10 * MIN });
  h.throttle();
  const t = token();
  await login(h, t);
  const held = await h.browsers.openPage("chat", `${SITE}/held`);
  await held.page.evaluate(
    () =>
      ((document.getElementById("i") as HTMLInputElement).value =
        "typed by the agent"),
  );
  h.browsers.hold(held.id);
  await Bun.sleep(62_000);
  since = Date.now();
  await h.machines.beforeSleep();
  const idle = (await cloudLog(since)).find((e) => e.kind === "browser-idle");
  const pulled = h.machines.version;
  check(
    "going to sleep: logins pulled back, then the browser machine's suspend asked",
    !!idle && idle.claims.done === false && pulled > 0,
    { version: pulled },
  );
  check(
    "…the browser machine suspended (paused)",
    (await cloud<{ state: string }>("/test/bm")).state === "paused",
  );
  await cloud("/test/suspend-assistant?ms=5000");
  await Bun.sleep(8000);
  since = Date.now();
  const value = await h.browsers
    .forAgent(held.id, "chat")
    .evaluate(() => (document.getElementById("i") as HTMLInputElement).value)
    .catch((e: Error) => `error: ${e.message}`);
  check(
    "after the assistant's resume: the held page is still there, same document",
    value === "typed by the agent",
    { value },
  );
  check(
    "…resumed through the cloud",
    (await cloudLog(since)).some(
      (e) => e.kind === "browser-start" && e.claims.open === "resume",
    ),
  );
  await endSession(h);
  const s2 = await status(h);
  check(
    "the logins pulled before the sleep are here",
    where(h) === "browser machine" && all(s2, t),
    { status: s2 },
  );
  await endSession(h);
}

async function behaviour() {
  const w = world("behaviour");
  const a = await w.browsers.openPage("chat", `${SITE}/held`);
  check("not throttled: local", where(w) === "local");
  w.throttle();
  const b = await w.browsers.openPage("chat", `${SITE}/held`);
  check(
    "throttling starts mid-session: the session doesn't move",
    where(w) === "local" && !!w.browsers.get(a.id) && !!w.browsers.get(b.id),
  );
  await endSession(w);
  const t = token();
  await login(w, t);
  check(
    "the next session goes to the browser machine",
    where(w) === "browser machine",
  );

  // The live view, encoded over there, forwarded through here.
  const anim = await w.browsers.openPage("chat", `${SITE}/anim`);
  await waitTitle(anim.page, "anim");
  const frames: number[] = [];
  const track = {
    open: true,
    packets: 0,
    onFeedback: undefined,
    sendFrame() {
      frames.push(performance.now());
      this.packets++;
    },
  };
  const size = await w.browsers.watchVideo(
    anim.id,
    "watcher",
    track as never,
    1280,
  );
  check("live view: streamed as video", !!size, { size });
  await Bun.sleep(4000);
  const from = performance.now();
  await Bun.sleep(8000);
  const n = frames.filter((f) => f >= from).length;
  check(
    "live view through the assistant: at most 15 fps",
    n > 0 && n / 8 <= 15.5,
    { fps: Math.round((n / 8) * 10) / 10 },
  );
  await w.browsers.unwatchConnection(anim.id, "watcher");
  await w.browsers.close(anim.id);

  // Idle a minute: the suspend is asked.
  const held = await w.browsers.openPage("chat", `${SITE}/held`);
  await held.page.evaluate(
    () =>
      ((document.getElementById("i") as HTMLInputElement).value =
        "before approval"),
  );
  w.browsers.hold(held.id);
  const lastUse = Date.now();
  let since = Date.now();
  let idle: { at: number } | undefined;
  for (let i = 0; i < 90 && !idle; i++) {
    await Bun.sleep(1000);
    idle = (await cloudLog(since)).find(
      (e) => e.kind === "browser-idle" && e.claims.done === false,
    );
  }
  check(
    "idle 60 s: the browser machine's suspend asked",
    !!idle && idle.at - lastUse >= 59_000 && idle.at - lastUse < 75_000,
    { afterMs: idle && idle.at - lastUse },
  );
  since = Date.now();
  const v = await w.browsers
    .forAgent(held.id, "chat")
    .evaluate(() => (document.getElementById("i") as HTMLInputElement).value)
    .catch((e: Error) => `error: ${e.message}`);
  check(
    "approval-held page, then approved: the same page carries on",
    v === "before approval",
    { value: v },
  );

  // Forgotten: the hold expires, the page closes; Try again opens it again, on the browser machine, logins kept.
  w.browsers.hold(held.id);
  advance(31 * MIN);
  await (w.browsers as unknown as { sweepIdle(): Promise<void> }).sweepIdle();
  check(
    "the 30-minute hold expired: page closed, session ended",
    !w.browsers.get(held.id) && !w.machines.remote,
  );
  since = Date.now();
  const s = await status(w);
  check(
    "Try again after the expiry: on the browser machine, still logged in",
    where(w) === "browser machine" && all(s, t),
    { status: s },
  );
  check(
    "…a new session (done, then new)",
    (await cloudLog(since)).some(
      (e) => e.kind === "browser-start" && e.claims.open === "new",
    ),
  );
  await endSession(w);
}

const which = process.argv[2];
try {
  if (which === "data") await data();
  else if (which === "failover") await failover();
  else if (which === "behaviour") await behaviour();
  else throw new Error(`unknown scenario ${which}`);
} catch (err) {
  check(`${which}: ran to the end`, false, {
    error: String((err as Error).stack ?? err),
  });
}
process.exit(failed ? 1 : 0);
