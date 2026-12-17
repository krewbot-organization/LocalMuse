// The private oMLX 0.8.5 server. Only this supervisor discovers and loads models.
import { lstatSync, realpathSync, readFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { MlxRuntime } from "./lamq.ts";
import { WordsError } from "./download.ts";
import { deepSeekOffload, inklingOffload, ds4Fields, omlxTarget, type Hardware, type LocalModelSpec } from "./models.ts";

export type OmlxRuntime = MlxRuntime & { engine: "omlx" };
// Populated only after the archived, signed runtime passes app qualification on the corresponding OS.
const builds: Partial<Record<15 | 26, OmlxRuntime & { treeSha256: string }>> = {
  15: {
    engine: "omlx",
    build: "0.8.5-macos15-1a878899e-49876611072-1",
    sha256: "ece9acf0eaa935d349eb2ad4466ee64c66a4c2e93c92c3861e67ae8342f2b7df",
    sizeBytes: 628352000,
    treeSha256: "5c534b8a85358617859f3af387851721408cf0dcf2dff68ef8b9c3d350b978b3",
  },
  26: {
    engine: "omlx",
    build: "0.8.5-macos26-1a878899e-49876611072-1",
    sha256: "d6d0859d9c7e8c6180b412b830fd0263e2263f8b139d7bc568a19b7fd74ed95a",
    sizeBytes: 657409615,
    treeSha256: "4c96491905d51fa260d294748d67553e82f1e9a5128a6f25d02cf3b60f56aff2",
  },
};
export function pinnedOmlx(hw: Hardware) {
  const target = omlxTarget(hw);
  return target && builds[target];
}

export function localOmlx(hw: Hardware) {
  const bin = process.env.KREWBOT_OMLX_BIN;
  return omlxTarget(hw) && bin && existsSync(bin) ? bin : undefined;
}

// A plain Python process would share Metal's cache with unrelated command-line tools.
// Only the bundled interpreter has our CFBundleIdentifier. Never grant the shared cache.
export function omlxInterpreter(binary: string) {
  const bin = dirname(binary);
  const bundle = join(dirname(bin), "KrewBotEngine.app", "Contents", "MacOS", "KrewBotEngine");
  if (process.platform !== "darwin" || basename(bin) !== "bin" || !existsSync(bundle)) return { executable: join(bin, "python3") };
  return { executable: bundle, metalCache: privateMetalCache() };
}

function privateMetalCache(): string | undefined {
  try {
    const result = Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_CACHE_DIR"], { env: {}, stderr: "ignore" });
    if (result.exitCode !== 0) return;
    const base = realpathSync(result.stdout.toString().trim());
    if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/C$/.test(base)) return;
    const cache = join(base, "com.krewbot.omlx.engine");
    for (const dir of [base, cache, join(cache, "com.apple.metal"), join(cache, "com.apple.metalfe")]) {
      if (dir !== base && !existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & (dir === cache ? 0o077 : 0o022)) return;
    }
    return cache;
  } catch {
    // A missing or unsuitable cache costs compilation time. Keep the original sandbox.
    return;
  }
}

export function omlxLaunch(
  o: { file: string; slotsDir: string; context: number; memoryGB?: number; model: LocalModelSpec },
  port: number,
  key: string,
  disk: number,
) {
  const id = basename(o.file);
  const base = join(o.slotsDir, "omlx");
  const home = join(base, "home");
  const cache = join(base, "cache");
  // An idle unload, a server restart or a crash can leave a cache without a live target to compare.
  const keyFile = join(base, "revision");
  // Inkling's DSpark draft head and on-demand experts cannot be active together.
  const inkling = inklingOffload(o.model, o.memoryGB);
  const fraction = inkling ? 48 / 128 : undefined;
  const revision = JSON.stringify(inkling ? [o.model, o.context, fraction] : [o.model, o.context]);
  if (!existsSync(keyFile) || readFileSync(keyFile, "utf8") !== revision) rmSync(base, { recursive: true, force: true });
  // Never reuse imported Python modules, user settings or credentials across starts.
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, revision, { mode: 0o600 });
  const config = join(home, ".omlx");
  mkdirSync(config, { mode: 0o700 });
  const { think, ...fields } = ds4Fields(o.model);
  const offload = deepSeekOffload(o.model);
  const settings = {
    ...fields,
    ...(offload
      ? {
          deepseek_v41_engram_ssd_offload: true,
          moe_expert_offload_enabled: true,
          moe_expert_offload_resident_fraction: 80 / 384,
        }
      : {}),
    ...(inkling ? { moe_expert_offload_enabled: true, moe_expert_offload_resident_fraction: fraction } : {}),
    enable_thinking: think,
    max_context_window: o.context,
    max_tokens: 8192,
    mtp_enabled: inkling ? false : (o.model.settings?.mtp ?? false),
    trust_remote_code: o.model.trustRemoteCode ?? false,
    qwen4_ple_ssd_offload: o.model.pleOffload ?? false,
  };
  writeFileSync(join(config, "model_settings.json"), JSON.stringify({ version: 3, models: { [id]: settings } }), { mode: 0o600 });
  const mb = Math.floor(Math.min(10 * 2 ** 30, disk * 0.05) / 2 ** 20);
  if (!mb) throw new Error("Cannot determine the oMLX disk cache budget");
  return {
    args: [
      "serve",
      "--base-path",
      config,
      "--model-dir",
      dirname(o.file),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--headless",
      "--no-hf-cache",
      "--max-concurrent-requests",
      String(o.model.slots),
      ...(offload ? ["--no-cache", "--memory-guard-gb", "76"] : ["--paged-ssd-cache-dir", cache, "--paged-ssd-cache-max-size", mb + "MB"]),
    ],
    env: {
      HOME: home,
      TMPDIR: home,
      OMLX_API_KEY: key,
      OMLX_GPU_KEEP_WARM_INTERVAL: "0",
      HF_HUB_OFFLINE: "1",
      TRANSFORMERS_OFFLINE: "1",
      HF_HOME: join(home, "hf"),
      HF_MODULES_CACHE: join(home, "modules"),
      XDG_CACHE_HOME: join(home, "cache"),
      HF_HUB_DISABLE_TELEMETRY: "1",
      TOKENIZERS_PARALLELISM: "false",
    },
  };
}

export async function loadOmlx(url: string, key: string, id: string, signal: AbortSignal) {
  const headers = { authorization: "Bearer " + key };
  const get = (token: string) => fetch(url + "/v1/models", { headers: { authorization: "Bearer " + token }, redirect: "error", signal });
  const denied = await get("invalid");
  await denied.body?.cancel();
  if (![401, 403].includes(denied.status)) throw new Error("oMLX authentication unavailable");
  const list = await get(key);
  const models = (await list.json()) as { data?: { id: string }[] };
  if (!list.ok || models.data?.length !== 1 || models.data[0]?.id !== id) throw new Error("Unexpected oMLX model directory");
  const load = await fetch(url + "/v1/models/" + encodeURIComponent(id) + "/load", { method: "POST", headers, redirect: "error", signal });
  if (load.status === 507) {
    await load.body?.cancel();
    throw new WordsError(
      "This Mac doesn't have enough free memory to load the model. Close other apps or choose a smaller model in Settings → Model.",
    );
  }
  if (!load.ok || ((await load.json()) as { model_id?: string }).model_id !== id)
    throw new Error("oMLX could not load the selected model (" + load.status + ")");
}
