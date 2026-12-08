// The target side of a live migration (design §17, decisions of 2026-11-08): a fresh container started
// with a one-time transfer code. It takes the files, the database snapshot and the secrets through the
// SSH tunnel, checks them by starting the server in standby (no listeners for devices, no scheduled
// work), and at handoff takes the final copy and starts for real. No pairing and no first run.
import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { resolvePaths, type Paths } from "../core/paths.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import type { App } from "../app.ts";
import { AREAS, areaRoots, describe, listFiles, tableCounts, type Area, type Manifest } from "./manifest.ts";
import { runDiagnostics, type Check } from "./diagnostics.ts";
import { checkSettings, type SettingsData } from "../settings/settings-file.ts";
import { systemBin } from "../core/system-bin.ts";
import { SCHEMA } from "../db/database.ts";

const log = logger("transfer");
export const TRANSFER_PORT = 47111;
/** Written when the handoff finished: later starts are ordinary ones, whatever the environment says. */
export const DONE_MARKER = "transfer.done";

export type RunningApp = App;

export interface ReceiverOptions {
  dataDir: string;
  userDir: string;
  code: string;
  secrets: () => SecretStore;
  /** Start the server on the received data: in standby for the checks, or for real. */
  startApp(standby: boolean): Promise<RunningApp>;
  port?: number;
  hostname?: string;
  /** The receiver listens (a cloud move's target forwards the splice's requests to it). */
  onListening?(port: number): void;
  /**
   * A cloud move's handoff (src/move/target.ts): after the final copy checked out and before it's taken; a
   * failure leaves the copy untaken (the Mac stays in charge).
   */
  beforeDone?(): Promise<void>;
}

export type ReceiverState = "waiting" | "checking" | "checked" | "finishing" | "done" | "failed";

/** Whether this start is an SSH migration's target: a transfer code, and no handoff yet (a cloud move's: move/target.ts). */
export function isTransferTarget(dataDir: string, env = process.env): boolean {
  return !!env.KREWBOT_TRANSFER_CODE && !existsSync(join(dataDir, DONE_MARKER));
}

/** Runs until the handoff; resolves with the real server. */
export function receiveTransfer(o: ReceiverOptions): Promise<RunningApp> {
  const paths = resolvePaths(o.dataDir, o.userDir);
  const roots = areaRoots(paths);
  let state: ReceiverState = "waiting";
  let standby: RunningApp | undefined;
  let lastChecks: Check[] = [];
  let error: string | undefined;
  let resolveDone!: (app: RunningApp) => void;
  const done = new Promise<RunningApp>((r) => (resolveDone = r));
  const incomingDb = `${paths.db}.incoming`;
  const expected = Buffer.from(o.code);

  const authorized = (req: Request) => {
    const got = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  /** Put the received database in place, drop what belongs to the old server only, and check the copy. */
  const place = async (manifest: Manifest): Promise<Check[]> => {
    if (standby) {
      await standby.stop();
      standby = undefined;
    }
    if (!existsSync(incomingDb)) throw new Error("No database received");
    prepareDb(incomingDb);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(paths.db + suffix, { force: true });
    renameSync(incomingDb, paths.db);
    for (const area of AREAS) {
      const keep = new Set((manifest.files[area] ?? []).map((f) => f.path));
      for (const path of listFiles(roots[area], skipFor(paths, area))) if (!keep.has(path)) rmSync(join(roots[area], path));
    }
    return verify(paths, manifest, await o.secrets().list());
  };

  const server = Bun.serve({
    hostname: o.hostname ?? "0.0.0.0",
    port: o.port ?? TRANSFER_PORT,
    maxRequestBodySize: 64 * 1024 * 1024 * 1024,
    idleTimeout: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/transfer/")) return json({ error: "not_found" }, 404);
      if (!authorized(req)) return json({ error: "unauthorized" }, 401);
      try {
        switch (`${req.method} ${url.pathname}`) {
          case "GET /transfer/status":
            // Its schema: a source on a newer one stops before copying a database this side couldn't open.
            return json({ state, error, checks: lastChecks, schema: SCHEMA });
          case "PUT /transfer/files": {
            const area = url.searchParams.get("area") as Area;
            if (!AREAS.includes(area)) return json({ error: "bad area" }, 400);
            // Extracted as it comes in, never kept whole first: a Mac's storage folder goes straight
            // into the cloud storage folder, and can be bigger than the volume.
            mkdirSync(roots[area], { recursive: true });
            const x = Bun.spawn(lowPriority([systemBin("tar"), "-xf", "-", "-C", roots[area]]), {
              stdin: req,
              stdout: "ignore",
              stderr: "pipe",
            });
            const code = await x.exited;
            if (code !== 0) throw new Error(`tar: ${(await new Response(x.stderr).text()).slice(0, 300)}`);
            return json({ ok: true });
          }
          case "POST /transfer/diff": {
            // Which of the source's files this side lacks or has different (the standby server may have
            // touched some, e.g. git refreshing its index): those are what the next copy sends.
            const files = (await req.json()) as Manifest["files"];
            const differ = {} as Record<Area, string[]>;
            for (const area of AREAS) {
              const now = new Map((await describe(roots[area], [], skipFor(paths, area))).map((e) => [e.path, e.sha256]));
              differ[area] = (files[area] ?? []).filter((f) => now.get(f.path) !== f.sha256).map((f) => f.path);
            }
            return json(differ);
          }
          case "PUT /transfer/db":
            await Bun.write(incomingDb, req);
            return json({ ok: true });
          case "PUT /transfer/settings": {
            // The target keeps its own network section (ports, LAN binding); the rest is the source's, its relay
            // and Tailscale settings included (the devices follow through the relay, design §17).
            const file = join(paths.dataDir, "settings.json");
            const own = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as SettingsData).network : undefined;
            const text = `${JSON.stringify({ ...((await req.json()) as SettingsData), ...(own ? { network: own } : {}) }, null, 2)}\n`;
            const errors = checkSettings(text);
            if (errors.length) return json({ error: `settings.json: ${errors.join("; ")}` }, 400);
            writeFileSync(file, text, { mode: 0o600 });
            return json({ ok: true });
          }
          case "PUT /transfer/secrets": {
            const values = (await req.json()) as Record<string, string>;
            const store = o.secrets();
            for (const name of await store.list()) if (!(name in values)) await store.delete(name);
            for (const [name, value] of Object.entries(values)) await store.set(name, value);
            return json({ ok: true, count: Object.keys(values).length });
          }
          case "POST /transfer/check": {
            if (state === "finishing" || state === "done") return json({ error: "already handed off" }, 409);
            state = "checking";
            const manifest = (await req.json()) as Manifest;
            const copy = await place(manifest);
            if (copy.some((c) => !c.ok)) {
              state = "checked";
              lastChecks = copy;
              return json({ ok: false, checks: copy });
            }
            standby = await o.startApp(true);
            lastChecks = [...copy, ...(await runDiagnostics(standby.services))];
            state = "checked";
            return json({ ok: lastChecks.every((c) => c.ok), checks: lastChecks });
          }
          case "POST /transfer/finish": {
            if (state === "finishing" || state === "done") return json({ error: "already handed off" }, 409);
            state = "finishing";
            const manifest = (await req.json()) as Manifest;
            const copy = await place(manifest);
            if (copy.some((c) => !c.ok)) {
              state = "checked";
              return json({ ok: false, checks: copy });
            }
            if (o.beforeDone) {
              try {
                await o.beforeDone();
              } catch (err) {
                state = "checked";
                const detail = err instanceof Error ? err.message : String(err);
                log.error("the handoff failed", { detail });
                return json({ ok: false, checks: [...copy, { name: "Handoff", ok: false, detail }] });
              }
            }
            writeFileSync(join(paths.dataDir, DONE_MARKER), `${new Date().toISOString()}\n`, { mode: 0o600 });
            // Starting for real links to the relay with the assistant's key (it came with the secrets).
            const app = await o.startApp(false);
            state = "done";
            log.info("migration received; running");
            setTimeout(() => {
              server.stop(true);
              resolveDone(app);
            }, 500);
            return json({ ok: true });
          }
          default:
            return json({ error: "not_found" }, 404);
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        log.error("transfer step failed", { path: url.pathname, error });
        if (state === "checking" || state === "finishing") state = "failed";
        return json({ error }, 500);
      }
    },
  });
  log.info("waiting for the transfer", { port: server.port });
  o.onListening?.(server.port!);
  return done;
}

/** What the old server had that the new one makes for itself: its host device, its engine sessions, its tailnet name. */
export function prepareDb(file: string): void {
  const db = new Database(file);
  try {
    db.run("DELETE FROM devices WHERE is_host = 1");
    db.run("DELETE FROM chat_engine_sessions");
    db.run("DELETE FROM kv WHERE key IN ('tailscale.name', 'migration.cloud')");
  } finally {
    db.close();
  }
}

/** The container's userDir is inside dataDir: its own files there aren't part of the copy. */
function skipFor(paths: Paths, area: Area): string[] {
  return area === "user"
    ? [paths.attachments, paths.certs, paths.engineState, paths.run, dirname(paths.db)].filter((d) => d.startsWith(paths.userDir + "/"))
    : [];
}

/** Record counts, file hashes and the number of secrets match what the source sent. */
export async function verify(paths: Paths, manifest: Manifest, secretNames: string[]): Promise<Check[]> {
  const roots = areaRoots(paths);
  const checks: Check[] = [];
  const counts = tableCounts(paths.db);
  const wrongTables = Object.keys(manifest.counts).filter(
    (t) => t !== "devices" && t !== "chat_engine_sessions" && t !== "kv" && counts[t] !== manifest.counts[t],
  );
  checks.push({
    name: "Records",
    ok: wrongTables.length === 0,
    detail: wrongTables.length ? `Counts differ in ${wrongTables.join(", ")}` : `${Object.keys(counts).length} tables match`,
  });
  let files = 0;
  const bad: string[] = [];
  for (const area of AREAS) {
    const now = new Map((await describe(roots[area], [], skipFor(paths, area))).map((e) => [e.path, e.sha256]));
    for (const f of manifest.files[area] ?? []) {
      files++;
      if (now.get(f.path) !== f.sha256) bad.push(`${area}/${f.path}`);
    }
  }
  checks.push({
    name: "Files",
    ok: bad.length === 0,
    detail: bad.length ? `${bad.length} differ, e.g. ${bad.slice(0, 3).join(", ")}` : `${files} files match`,
  });
  checks.push({ name: "Secrets", ok: secretNames.length === manifest.secrets, detail: `${secretNames.length} of ${manifest.secrets}` });
  return checks;
}
