// lamq, LookAtMyQuant's MLX runtime: the engine of the models whose list entry says "engine": "lamq". At about 470 MB
// it isn't in the app: it downloads with the first such model chosen (one more file of its download, with the same
// progress, disk check and SHA-256 check), from the update server at the build pinned below, and is unpacked once into
// the models folder. The lamq-build workflow builds it, signs every Mach-O in it and notarizes it (docs/releasing.md,
// "lamq"). A lamq model's own files are tars, unpacked into one folder before it loads.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hashShards, runtimeDigest } from "./verify.ts";
import { lowPriority } from "../../core/low-priority.ts";
import { systemBin } from "../../core/system-bin.ts";
import { DISK_HEADROOM, fileIdentity, freeBytes, LowDiskError, sha256File } from "./download.ts";
import { modelFiles, totalBytes, type LocalModelSpec, type ModelPart } from "./models.ts";

/** A build of the runtime on the update server: the lamq-build workflow's `lamq_build`, `lamq_sha256` and `lamq_size`. */
export type LamqRuntime = MlxRuntime & { engine?: "lamq" };
export interface MlxRuntime {
  engine?: "lamq" | "omlx";
  build: string;
  /** Digest of the signed, unpacked oMLX runtime, pinned by the server build. */
  treeSha256?: string;
  sha256: string;
  sizeBytes: number;
  /** Where it's downloaded from, when not the update server (tests). */
  url?: string;
}

/**
 * The runtime this app downloads, as the lamq-build workflow printed it (lamq c7052976 + our patches, mlx 0.32.5). Left
 * empty, lamq models are left out of the list (a build from source runs one with KREWBOT_LAMQ_BIN).
 */
export const LAMQ_RUNTIME: LamqRuntime = {
  build: "c7052976b-3579c2714",
  sha256: "4805d9cd74eefe02a42c1d89efb4dc56659346628f62e2683568fc15b09f6993",
  sizeBytes: 147066203,
};

const UPDATES = "https://krewbot-updates.threenineosevenllc.workers.dev";
/** Unpacked, the runtime takes about this many times its download. */
const UNPACKED_RATIO = 4;
export const MARK = ".krewbot-sha256";

/** The pinned runtime, or undefined while none is. */
export const pinnedRuntime = (): LamqRuntime | undefined => (LAMQ_RUNTIME.build ? LAMQ_RUNTIME : undefined);

/** The runtime's download, kept in the models folder beside the models (checked before every load, as they are). */
export function runtimeFile(r: MlxRuntime): ModelPart & { url: string } {
  const engine = r.engine ?? "lamq";
  return {
    file: `${engine}-runtime-${r.build}.tar.gz`,
    sha256: r.sha256,
    sizeBytes: r.sizeBytes,
    url: r.url ?? `${UPDATES}/${engine}/${r.build}/${engine}-runtime-macos-arm64.tar.gz`,
  };
}

/** lamq from a folder build-lamq-env.sh made (KREWBOT_LAMQ_BIN: its bin/lamq), for builds from source; else undefined. */
export function localLamq(env = process.env): string | undefined {
  const bin = env.KREWBOT_LAMQ_BIN;
  return bin && existsSync(bin) ? bin : undefined;
}

/** The runtime's folder for its bin/lamq: what its sandbox lets it run and read. */
export const runtimeRoot = (lamq: string) => dirname(dirname(realpathSync(lamq)));

/** Reuse only an installation matching the server build's trusted runtime digest. */
export async function verifiedRuntime(dir: string, r: MlxRuntime, signal: AbortSignal) {
  if (r.engine !== "omlx" || !r.treeSha256) return;
  const dest = join(dir, "omlx-runtime", r.build);
  if (!existsSync(dest)) return;
  try {
    if ((await runtimeDigest(dest, signal)) === r.treeSha256) return join(dest, "bin", "omlx");
  } catch {
    signal.throwIfAborted();
    // An invalid or incomplete installation is replaced from the checked download.
  }
}

export async function installRuntime(dir: string, r: MlxRuntime, signal?: AbortSignal): Promise<string> {
  const engine = r.engine ?? "lamq";
  const root = join(dir, engine + "-runtime");
  const dest = join(root, r.build);
  const bin = join(dest, "bin", engine);
  // Never authorize Python with a writable marker.
  if (engine === "lamq" && marked(dest, r.sha256)) return bin;
  mkdirSync(root, { recursive: true });
  for (const old of readdirSync(root)) if (old !== r.build) rmSync(join(root, old), { recursive: true, force: true });
  if (freeBytes(dir) < r.sizeBytes * UNPACKED_RATIO + DISK_HEADROOM) throw new LowDiskError(r.sizeBytes * UNPACKED_RATIO + DISK_HEADROOM);
  // It has its interpreter's links (python → python3.12) and needs them: a SHA-256 pinned here, not a list's.
  const pin = engine === "omlx" ? r.treeSha256 : undefined;
  // The trusted oMLX digest includes all three execute bits. A private umask
  // would otherwise turn 0755 into 0700. Keep the enclosing directory private.
  const flags = pin ? ["-xzp", "--no-same-owner"] : ["-xz"];
  await untar([join(dir, runtimeFile(r).file)], dest, [...flags, "--strip-components", "1"], pin ? undefined : r.sha256, false);
  if (pin && (await runtimeDigest(dest, signal)) !== pin) throw new Error("Unpacked runtime failed verification");
  return bin;
}

/** A lamq model's folder: `<models>/lamq/<its first tar's name without .tar>`. */
export const lamqFolder = (dir: string, m: Pick<LocalModelSpec, "file">) => join(dir, "lamq", m.file.replace(/\.tar$/, ""));

/**
 * A lamq model's folder, unpacked from its checked tars (in order, into one folder) once, and again when any SHA-256
 * changed. Only plain files and folders come out of them: anything else (a link, a device) fails it.
 */
export async function unpackModel(dir: string, m: LocalModelSpec, signal?: AbortSignal): Promise<string> {
  const dest = m.engine === "omlx" ? omlxFolder(dir, m) : lamqFolder(dir, m);
  const want = modelFiles(m)
    .map((f) => f.sha256)
    .join("\n");
  if (m.engine !== "omlx" && marked(dest, want)) return dest;
  rmSync(dest, { recursive: true, force: true });
  rmSync(`${dest}.part`, { recursive: true, force: true });
  if (freeBytes(dir) < totalBytes(m) + DISK_HEADROOM) throw new LowDiskError(totalBytes(m) + DISK_HEADROOM);
  mkdirSync(dirname(dest), { recursive: true });
  await untar(
    modelFiles(m).map((f) => join(dir, f.file)),
    dest,
    ["-x"],
    want,
    true,
  );
  if (m.treeSha256 && !(await verifyInstallation(dest, m.treeSha256, signal))) throw new Error("Unpacked model failed verification");
  return dest;
}

export const omlxFolder = (dir: string, m: Pick<LocalModelSpec, "file">) => join(dir, "omlx", m.file, "weights");

/** The signed tree still authenticates every name and every non-weight file. */
export async function verifiedOmlxFolder(dir: string, m: LocalModelSpec, signal: AbortSignal) {
  if (m.engine !== "omlx" || !m.treeSha256) return;
  const folder = omlxFolder(dir, m);
  if (existsSync(folder) && (await verifyInstallation(folder, m.treeSha256, signal))) return folder;
}

function treeFiles(dir: string) {
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid model directory");
  plainOnly(dir);
  return (readdirSync(dir, { recursive: true }) as string[]).sort().filter((name) => name !== MARK && lstatSync(join(dir, name)).isFile());
}
function digest(files: string[][]) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(files)).digest("hex");
}
export async function treeDigest(dir: string, signal?: AbortSignal) {
  return digest(await hashShards(dir, treeFiles(dir), signal));
}

// Cache only data shard hashes. Metadata detects ordinary edits, not adversarial
// replacement of both the data and its receipt. Never use this for executable code.
export async function verifyInstallation(dir: string, expected: string, signal?: AbortSignal) {
  const names = treeFiles(dir);
  const marker = join(dir, MARK);
  const weights = names.filter((name) => name.endsWith(".safetensors"));
  const ids = weights.map((name) => fileIdentity(join(dir, name)));
  let saved: unknown;
  if (existsSync(marker) && lstatSync(marker).size < 2 ** 20) {
    try {
      saved = JSON.parse(readFileSync(marker, "utf8"));
    } catch {
      /* Older marker: verify once. */
    }
  }
  if (Array.isArray(saved) && saved[0] === expected && Array.isArray(saved[1]) && Array.isArray(saved[2])) {
    if (JSON.stringify(saved[1]) !== JSON.stringify(ids) || saved[2].length !== weights.length) return false;
    const hashes = new Map(weights.map((name, i) => [name, saved[2][i]]));
    const files: string[][] = [];
    for (const name of names) {
      const hash = hashes.has(name) ? hashes.get(name) : await sha256File(join(dir, name), signal);
      if (typeof hash !== "string") return false;
      files.push([name, hash]);
    }
    return digest(files) === expected;
  }
  const files = await hashShards(dir, names, signal);
  if (digest(files) !== expected || weights.some((name, i) => fileIdentity(join(dir, name)) !== ids[i])) return false;
  const hashes = files.filter(([name]) => name!.endsWith(".safetensors")).map(([, sum]) => sum);
  writeFileSync(marker, JSON.stringify([expected, ids, hashes]), { mode: 0o600 });
  return true;
}

const marked = (dest: string, sha: string) => existsSync(join(dest, MARK)) && readFileSync(join(dest, MARK), "utf8") === sha;

/**
 * Unpacks `tars` into `dest` through `dest.part` (none left on failure), with `plain` only plain files and folders,
 * and marks it with `mark`.
 */
async function untar(tars: string[], dest: string, flags: string[], mark: string | undefined, plain: boolean) {
  const part = `${dest}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true, mode: 0o700 });
  try {
    for (const tar of tars) await extractArchive(tar, part, flags);
    if (plain) plainOnly(part);
    if (mark !== undefined) writeFileSync(join(part, MARK), mark);
    rmSync(dest, { recursive: true, force: true });
    renameSync(part, dest);
  } catch (err) {
    rmSync(part, { recursive: true, force: true });
    throw err;
  }
}

/** Throws unless everything under `dir` is a folder or a regular file with one link. */
function plainOnly(dir: string) {
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const s = lstatSync(join(dir, name));
    if (!s.isDirectory() && !(s.isFile() && s.nlink === 1)) throw new Error(`the model's tar holds ${name}, not a plain file`);
  }
}

async function extractArchive(tar: string, dir: string, flags: string[]) {
  const p = Bun.spawn(lowPriority([systemBin("tar"), ...flags, "-f", tar, "-C", dir]), { stdout: "ignore", stderr: "pipe" });
  const errors = new Response(p.stderr).text();
  const [code, message] = await Promise.all([p.exited, errors]);
  if (code !== 0) throw new Error(`tar: ${message.slice(0, 300)}`);
}

// Keep a failed or interrupted tar isolated from the checkpointed files.
// Both folders are on the same volume, so merging files takes no copy.
export async function extractShard(tar: string, part: string) {
  const temp = join(dirname(part), "extract");
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { mode: 0o700 });
  try {
    await extractArchive(tar, temp, ["-x"]);
    const names = treeFiles(temp);
    treeFiles(part);
    for (const name of names) {
      const file = join(part, name);
      mkdirSync(dirname(file), { recursive: true });
      renameSync(join(temp, name), file);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
