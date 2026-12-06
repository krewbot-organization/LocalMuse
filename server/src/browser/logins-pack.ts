// The logins pack (design §14, browser machine): what of KrewBot's Chromium profile moves between a hosted assistant
// and its browser machine. Only the login files (cookies, local storage, IndexedDB, saved passwords and autofill,
// preferences), never the cache, sessions, history or the Singleton* locks (a copy with them is refused by Chromium on
// the other machine), plus `krewbot-logins.json`: `{version, cookies}`, where `cookies` are the running Chromium's own
// (Storage.getCookies, session cookies included; empty when packed from a closed profile). A tar, streamed both ways.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { lowPriority } from "../core/low-priority.ts";
import { systemBin } from "../core/system-bin.ts";

/**
 * The profile's login files, where present. Today's Chromium keeps localStorage in the SQLite file
 * Default/LocalStorage (the older "Local Storage" folder alone lost it, tested 2026-12-05); WebStorage holds the
 * quota database that lists origins with storage.
 */
export const LOGIN_FILES = [
  "Local State",
  "Default/Preferences",
  "Default/Secure Preferences",
  "Default/Cookies",
  "Default/Cookies-journal",
  "Default/Network",
  "Default/LocalStorage",
  "Default/LocalStorage-journal",
  "Default/LocalStorage-wal",
  "Default/Local Storage",
  "Default/WebStorage",
  "Default/IndexedDB",
  "Default/Login Data",
  "Default/Login Data-journal",
  "Default/Login Data For Account",
  "Default/Web Data",
] as const;

export const LOGINS_META = "krewbot-logins.json";

/** A cookie as CDP's Storage.getCookies gives it (the fields Storage.setCookies takes back). */
export interface PackCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  session?: boolean;
}

export interface LoginsMeta {
  version: number;
  cookies: PackCookie[];
}

/** The cookies as Storage.setCookies takes them: a session cookie without its expiry. */
export function cookieParams(cookies: PackCookie[]): Record<string, unknown>[] {
  return cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    ...(!c.session && c.expires !== undefined && c.expires > 0 ? { expires: c.expires } : {}),
  }));
}

/**
 * The pack of `profile` as a stream: its login files that are there, and the meta (written to `scratch`, never into
 * the profile). `done` settles once tar exits (rejects when it failed).
 */
export function packProfile(
  profile: string,
  meta: LoginsMeta,
  scratch: string,
): { stream: ReadableStream<Uint8Array>; done: Promise<void> } {
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  writeFileSync(join(scratch, LOGINS_META), JSON.stringify(meta), { mode: 0o600 });
  const files = LOGIN_FILES.filter((f) => existsSync(join(profile, f)));
  // Work below the server (a profile's IndexedDB can be hundreds of MB).
  const [cmd, ...args] = lowPriority([systemBin("tar"), "-cf", "-", "-C", profile, ...files, "-C", scratch, LOGINS_META]);
  const p = spawn(cmd!, args, { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-500)));
  const done = new Promise<void>((resolve, reject) =>
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`packing the logins failed: ${err.trim() || code}`)))),
  );
  return { stream: Readable.toWeb(p.stdout!) as unknown as ReadableStream<Uint8Array>, done };
}

/** Writes a stream into a tar's stdin; tar's exit. */
function intoTar(tarArgs: string[], body: ReadableStream<Uint8Array> | null): Promise<void> {
  const [cmd, ...args] = lowPriority([systemBin("tar"), ...tarArgs]);
  const p = spawn(cmd!, args, { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  p.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-500)));
  const exited = new Promise<void>((resolve, reject) =>
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed: ${err.trim() || code}`)))),
  );
  return (async () => {
    try {
      if (body)
        for await (const chunk of body as unknown as AsyncIterable<Uint8Array>)
          if (!p.stdin!.write(chunk)) await new Promise((r) => p.stdin!.once("drain", r));
    } finally {
      p.stdin!.end();
    }
    await exited;
  })();
}

/** The browser machine's side: a pack from its own assistant, unpacked into `dir` (its tmpfs). Its meta. */
export async function unpackInto(body: ReadableStream<Uint8Array> | null, dir: string): Promise<LoginsMeta> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await intoTar(["-xf", "-", "-C", dir], body);
  const metaFile = join(dir, LOGINS_META);
  const meta = existsSync(metaFile) ? (JSON.parse(readFileSync(metaFile, "utf8")) as LoginsMeta) : { version: 0, cookies: [] };
  rmSync(metaFile, { force: true });
  return { version: Number(meta.version) || 0, cookies: Array.isArray(meta.cookies) ? meta.cookies : [] };
}

/** Whether a tar member's name is one of the pack's: a listed file or something inside a listed folder. */
export function allowedMember(name: string): boolean {
  const n = name.replace(/\/$/, "");
  if (n.startsWith("/") || n.split("/").some((part) => part === ".." || part === ".")) return false;
  if (n === LOGINS_META || n === "Default") return true;
  return LOGIN_FILES.some((f) => n === f || n.startsWith(`${f}/`));
}

export type TakeResult = { taken: true; version: number } | { taken: false; reason: "stale"; version: number; local: number };

/**
 * The assistant's side: a pack from the browser machine, taken into the profile only if its version is higher than
 * `local` (never by file times: the browser machine's clock lags after a resume). Written to `scratch` first and
 * checked (plain files and folders only, only the pack's names); then the listed files replace the profile's, the
 * rest of the profile stays, and the pack's cookies wait in the profile for its next launch (`pendingCookies`).
 */
export async function takePack(
  body: ReadableStream<Uint8Array> | null,
  profile: string,
  local: number,
  scratch: string,
): Promise<TakeResult> {
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  try {
    const tar = join(scratch, "in.tar");
    await Bun.write(tar, new Response(body));
    const list = Bun.spawnSync([systemBin("tar"), "-tvf", tar], { stdout: "pipe", stderr: "pipe" });
    if (list.exitCode !== 0) throw new Error(`not a logins pack: ${list.stderr.toString().trim().slice(0, 200)}`);
    const names = Bun.spawnSync([systemBin("tar"), "-tf", tar], { stdout: "pipe" })
      .stdout.toString()
      .split("\n")
      .filter(Boolean);
    const kinds = list.stdout
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => l[0]);
    if (kinds.some((k) => k !== "-" && k !== "d")) throw new Error("a logins pack may hold only files and folders");
    const bad = names.find((n) => !allowedMember(n));
    if (bad !== undefined) throw new Error(`a logins pack may not hold ${JSON.stringify(bad.slice(0, 80))}`);
    const metaText = Bun.spawnSync([systemBin("tar"), "-xOf", tar, LOGINS_META], { stdout: "pipe" }).stdout.toString();
    const meta = JSON.parse(metaText || "{}") as Partial<LoginsMeta>;
    const version = Number(meta.version);
    if (!Number.isSafeInteger(version)) throw new Error("the logins pack has no version");
    if (version <= local) return { taken: false, reason: "stale", version, local };
    const out = join(scratch, "new");
    mkdirSync(out, { mode: 0o700 });
    const x = Bun.spawnSync([systemBin("tar"), "-xf", tar, "-C", out], { stderr: "pipe" });
    if (x.exitCode !== 0) throw new Error(`couldn't unpack the logins: ${x.stderr.toString().trim().slice(0, 200)}`);
    mkdirSync(join(profile, "Default"), { recursive: true, mode: 0o700 });
    for (const f of LOGIN_FILES) {
      rmSync(join(profile, f), { recursive: true, force: true });
      if (existsSync(join(out, f))) {
        mkdirSync(dirname(join(profile, f)), { recursive: true, mode: 0o700 });
        renameSync(join(out, f), join(profile, f));
      }
    }
    writeFileSync(join(profile, LOGINS_META), JSON.stringify({ version, cookies: Array.isArray(meta.cookies) ? meta.cookies : [] }), {
      mode: 0o600,
    });
    return { taken: true, version };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The cookies a taken pack left for the profile's next launch; `consume` drops them (they're set once). */
export function pendingCookies(profile: string, consume = false): PackCookie[] {
  const f = join(profile, LOGINS_META);
  if (!existsSync(f)) return [];
  let cookies: PackCookie[] = [];
  try {
    const meta = JSON.parse(readFileSync(f, "utf8")) as Partial<LoginsMeta>;
    if (Array.isArray(meta.cookies)) cookies = meta.cookies;
  } catch {
    // unreadable: dropped
  }
  if (consume) rmSync(f, { force: true });
  return cookies;
}

/** Cookies kept for the profile's next launch (the session cookies of a Chromium that's closing). */
export function keepCookies(profile: string, cookies: PackCookie[]): void {
  writeFileSync(join(profile, LOGINS_META), JSON.stringify({ version: 0, cookies }), { mode: 0o600 });
}
