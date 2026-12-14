// lamq, LookAtMyQuant's MLX runtime: the engine of the models whose list entry says "engine": "lamq". At about 470 MB
// it isn't in the app: it downloads with the first such model chosen (one more file of its download, with the same
// progress, disk check and SHA-256 check), from the update server at the build pinned below, and is unpacked once into
// the models folder. The lamq-build workflow builds it, signs every Mach-O in it and notarizes it (docs/releasing.md,
// "lamq"). A lamq model's own files are tars, unpacked into one folder before it loads.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { lowPriority } from "../../core/low-priority.ts";
import { systemBin } from "../../core/system-bin.ts";
import { DISK_HEADROOM, freeBytes, LowDiskError } from "./download.ts";
import { modelFiles, totalBytes, type LocalModelSpec, type ModelPart } from "./models.ts";

/** A build of the runtime on the update server: the lamq-build workflow's `lamq_build`, `lamq_sha256` and `lamq_size`. */
export interface LamqRuntime {
  build: string;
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
const MARK = ".krewbot-sha256";

/** The pinned runtime, or undefined while none is. */
export const pinnedRuntime = (): LamqRuntime | undefined => (LAMQ_RUNTIME.build ? LAMQ_RUNTIME : undefined);

/** The runtime's download, kept in the models folder beside the models (checked before every load, as they are). */
export function runtimeFile(r: LamqRuntime): ModelPart & { url: string } {
  return {
    file: `lamq-runtime-${r.build}.tar.gz`,
    sha256: r.sha256,
    sizeBytes: r.sizeBytes,
    url: r.url ?? `${UPDATES}/lamq/${r.build}/lamq-runtime-macos-arm64.tar.gz`,
  };
}

/** lamq from a folder build-lamq-env.sh made (KREWBOT_LAMQ_BIN: its bin/lamq), for builds from source; else undefined. */
export function localLamq(env = process.env): string | undefined {
  const bin = env.KREWBOT_LAMQ_BIN;
  return bin && existsSync(bin) ? bin : undefined;
}

/** The runtime's folder for its bin/lamq: what its sandbox lets it run and read. */
export const runtimeRoot = (lamq: string) => dirname(dirname(realpathSync(lamq)));

/**
 * The runtime, unpacked from its checked download into `<models>/lamq-runtime/<build>` once (a build left there from
 * before is deleted); its bin/lamq.
 */
export async function installRuntime(dir: string, r: LamqRuntime): Promise<string> {
  const root = join(dir, "lamq-runtime");
  const dest = join(root, r.build);
  const bin = join(dest, "bin", "lamq");
  if (marked(dest, r.sha256)) return bin;
  mkdirSync(root, { recursive: true });
  for (const old of readdirSync(root)) if (old !== r.build) rmSync(join(root, old), { recursive: true, force: true });
  if (freeBytes(dir) < r.sizeBytes * UNPACKED_RATIO + DISK_HEADROOM) throw new LowDiskError(r.sizeBytes * UNPACKED_RATIO + DISK_HEADROOM);
  // It has its interpreter's links (python → python3.12) and needs them: a SHA-256 pinned here, not a list's.
  await untar([join(dir, runtimeFile(r).file)], dest, ["-xz", "--strip-components", "1"], r.sha256, false);
  return bin;
}

/** A lamq model's folder: `<models>/lamq/<its first tar's name without .tar>`. */
export const lamqFolder = (dir: string, m: Pick<LocalModelSpec, "file">) => join(dir, "lamq", m.file.replace(/\.tar$/, ""));

/**
 * A lamq model's folder, unpacked from its checked tars (in order, into one folder) once, and again when any SHA-256
 * changed. Only plain files and folders come out of them: anything else (a link, a device) fails it.
 */
export async function unpackModel(dir: string, m: LocalModelSpec): Promise<string> {
  const dest = lamqFolder(dir, m);
  const want = modelFiles(m)
    .map((f) => f.sha256)
    .join("\n");
  if (marked(dest, want)) return dest;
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
  return dest;
}

const marked = (dest: string, sha: string) => existsSync(join(dest, MARK)) && readFileSync(join(dest, MARK), "utf8") === sha;

/**
 * Unpacks `tars` into `dest` through `dest.part` (none left on failure), with `plain` only plain files and folders,
 * and marks it with `mark`.
 */
async function untar(tars: string[], dest: string, flags: string[], mark: string, plain: boolean) {
  const part = `${dest}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  try {
    for (const tar of tars) {
      const p = Bun.spawn(lowPriority([systemBin("tar"), ...flags, "-f", tar, "-C", part]), { stdout: "ignore", stderr: "pipe" });
      if ((await p.exited) !== 0) throw new Error(`tar: ${(await new Response(p.stderr).text()).slice(0, 300)}`);
    }
    if (plain) plainOnly(part);
    writeFileSync(join(part, MARK), mark);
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
