// The cloud's stand-in for the browser-machine end-to-end test (run.sh), run on the host: the gateway's
// browser messages and heartbeat as the contract has them, with the browser machine's suspend and resume played by
// `docker pause` / `docker unpause` (a suspend keeps the pages), its loss by `docker kill`. It doesn't check the
// envelope's signature (the gateway's own tests do): it reads the claims, grants the browser machine encrypted to the
// one-time key, and logs every message. /test/* lets the test steer it.
import { encryptResult } from "../../server/src/move/crypto.ts";

const PORT = Number(process.env.CLOUD_PORT ?? 18_877);
const BM = process.env.BM_CONTAINER!;
const ASSISTANT = process.env.ASSISTANT_CONTAINER!;
const grant = {
  address: process.env.BM_ADDRESS!,
  port: 8801,
  generation: Number(process.env.BM_GENERATION ?? 1),
  key: process.env.BM_KEY!,
};
let mode:
  | { kind: "grant" }
  | { kind: "refuse"; error: string }
  | { kind: "silent" }
  | { kind: "grant-other"; address?: string; key?: string } = {
  kind: "grant",
};
let credit = {
  usedSeconds: 0,
  creditSeconds: 30 * 3600,
  capSeconds: 1800,
  resetsAt: 1_900_000_000,
};
const log: { at: number; kind: string; claims: Record<string, unknown> }[] = [];

const docker = async (...args: string[]) => {
  const p = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  await p.exited;
  return (await new Response(p.stdout).text()).trim();
};
/** The browser machine's suspends and resumes, one at a time and in order (as the cloud's own are). */
let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(f: () => Promise<T>): Promise<T> => {
  const r = queue.then(f);
  queue = r.catch(() => {});
  return r;
};
/** The session the browser machine was last started for: an idle word of an earlier one doesn't suspend it. */
let started: unknown;
const state = async (c: string) =>
  docker("inspect", "-f", "{{.State.Status}}", c);

Bun.serve({
  hostname: "::",
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/v1/vm/")) {
      const { jws } = (await req.json()) as { jws: string };
      const claims = JSON.parse(
        Buffer.from(jws.split(".")[1] ?? "", "base64url").toString(),
      ) as Record<string, unknown>;
      const kind = url.pathname.slice("/v1/vm/".length);
      log.push({ at: Date.now(), kind, claims });
      if (kind === "heartbeat") return Response.json({ browser: credit });
      if (kind === "browser-idle") {
        const stale = await serial(async () => {
          if (claims.sessionId !== started) return true;
          if ((await state(BM)) === "running") await docker("pause", BM);
          return false;
        });
        if (stale)
          return Response.json({ error: "started_since" }, { status: 409 });
        return Response.json({ state: "suspending" }, { status: 202 });
      }
      if (kind === "browser-start") {
        if (mode.kind === "silent") {
          await Bun.sleep(40_000);
          return Response.json({ error: "try_later" }, { status: 503 });
        }
        if (mode.kind === "refuse")
          return Response.json({ error: mode.error, credit }, { status: 409 });
        await serial(async () => {
          started = claims.sessionId;
          if ((await state(BM)) === "paused") await docker("unpause", BM);
        });
        const g = {
          ...grant,
          credit,
          ...(mode.kind === "grant-other"
            ? {
                ...(mode.address ? { address: mode.address } : {}),
                ...(mode.key ? { key: mode.key } : {}),
              }
            : {}),
        };
        const request = String(Date.now()) + Math.random();
        return Response.json({
          request,
          box: await encryptResult(
            JSON.stringify(g),
            claims.resultKey as never,
            request,
          ),
        });
      }
      return Response.json({ ok: true });
    }
    // The test's controls.
    if (url.pathname === "/test/mode") {
      mode = (await req.json()) as typeof mode;
      return Response.json(mode);
    }
    if (url.pathname === "/test/credit") {
      credit = { ...credit, ...((await req.json()) as Partial<typeof credit>) };
      return Response.json(credit);
    }
    if (url.pathname === "/test/log")
      return Response.json(
        log.slice(Number(url.searchParams.get("since") ?? 0)),
      );
    if (url.pathname === "/test/bm")
      return Response.json({ state: await state(BM) });
    if (url.pathname === "/test/kill-browser") {
      if ((await state(BM)) === "paused") await docker("unpause", BM);
      await docker("kill", BM);
      return Response.json({ killed: true });
    }
    if (url.pathname === "/test/start-browser") {
      await docker("start", BM);
      await Bun.sleep(3000);
      await docker("exec", "-d", "-u", "browser", BM, "bun", "/tmp/site.js");
      await Bun.sleep(1000);
      await docker("pause", BM);
      return Response.json({ started: true });
    }
    if (url.pathname === "/test/grep") {
      // Every file on the browser machine holding the token: its disk and its memory (the tmpfs).
      const t = (url.searchParams.get("token") ?? "").replace(/[^a-z0-9]/g, "");
      const paused = (await state(BM)) === "paused";
      if (paused) await docker("unpause", BM);
      const out = await docker(
        "exec",
        BM,
        "sh",
        "-c",
        `grep -rlas --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev ${t} / || true`,
      );
      if (paused) await docker("pause", BM);
      return Response.json({ files: out.split("\n").filter(Boolean) });
    }
    if (url.pathname === "/test/suspend-assistant") {
      // As the cloud suspends the assistant: frozen with everything in memory, then resumed.
      const ms = Number(url.searchParams.get("ms") ?? 5000);
      setTimeout(async () => {
        await docker("pause", ASSISTANT);
        await Bun.sleep(ms);
        await docker("unpause", ASSISTANT);
      }, 300);
      return Response.json({ suspending: ms });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`cloud on :${PORT}`);
