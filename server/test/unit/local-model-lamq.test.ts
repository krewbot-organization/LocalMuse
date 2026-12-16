// Run on this Mac with lamq (LookAtMyQuant's MLX runtime) as a model's engine: the runtime downloaded with the model
// (checked, unpacked once, deleted with the last lamq model), the model's tars unpacked into one folder (plain files
// only; again only when one changed), `lamq serve` started by its runtime's Python with the model's settings, the key
// (on /health too) and our single-client patch's switch, and calls sent without llama-server's slot fields.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installRuntime, lamqFolder, runtimeFile, unpackModel, type LamqRuntime } from "../../src/runtime/local/lamq.ts";
import { runtimeDigest } from "../../src/runtime/local/verify.ts";
import { startLlama, stopLeftover } from "../../src/runtime/local/llama-server.ts";
import { LocalModel } from "../../src/runtime/local/local-model.ts";
import { lamqArgs, type LocalModelSpec } from "../../src/runtime/local/models.ts";

const root = mkdtempSync(join(tmpdir(), "krewbot-lamq-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const GB = 2 ** 30;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

const lamqModel: LocalModelSpec = {
  id: "qwen4-lamq",
  name: "Qwen4 35B (lamq)",
  engine: "lamq",
  file: "qwen4-lamq.tar",
  sha256: "a".repeat(64),
  sizeBytes: 1,
  minMemoryGB: 24,
  slots: 1,
  minApp: "1.3.0",
  settings: { reasoningEffort: "medium", temperature: 0.6, topP: 0.95, topK: 20 },
};

/** A tar (`flags` -czf for a .tar.gz) at `path` of what `make` puts in a fresh folder. */
function tar(path: string, make: (dir: string) => void, flags = "-cf") {
  const src = mkdtempSync(join(root, "src-"));
  make(src);
  const p = Bun.spawnSync(["tar", flags, path, "-C", src, ...readdirSync(src)]);
  expect(p.exitCode).toBe(0);
}
const files = (o: Record<string, string>) => (dir: string) => {
  for (const [name, text] of Object.entries(o)) writeFileSync(join(dir, name), text);
};

/** A runtime folder shaped as lamq-build packs it (lamq/bin/{lamq,python3}): python3 runs the fake lamq with Bun. */
function runtime(dir: string) {
  mkdirSync(join(dir, "lamq", "bin"), { recursive: true });
  writeFileSync(join(dir, "lamq", "bin", "lamq"), readFileSync(join(import.meta.dir, "../support/fake-lamq.ts")));
  writeFileSync(join(dir, "lamq", "bin", "python3.12"), `#!/bin/sh\n[ "$1" = "-I" ] && shift\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(dir, "lamq", "bin", "python3.12"), 0o755);
  symlinkSync("python3.12", join(dir, "lamq", "bin", "python3"));
}

test("a model's tars unpack into its folder under lamq/, again only when a SHA-256 changed; plain files only", async () => {
  const dir = join(root, "unpack");
  mkdirSync(dir, { recursive: true });
  tar(join(dir, "m.tar"), files({ "config.json": "{}", "layer_00.safetensors": "w" }));
  tar(join(dir, "m-table.tar"), files({ "ple_ngram.bin": "t" }));
  const m = { ...lamqModel, file: "m.tar", sha256: "1".repeat(64), parts: [{ file: "m-table.tar", sha256: "2".repeat(64), sizeBytes: 1 }] };
  const folder = await unpackModel(dir, m);
  expect(folder).toBe(join(dir, "lamq", "m"));
  expect(folder).toBe(lamqFolder(dir, m));
  expect(["config.json", "layer_00.safetensors", "ple_ngram.bin"].map((f) => existsSync(join(folder, f)))).toEqual([true, true, true]);
  // Unchanged: left as it is (a file added since stays).
  writeFileSync(join(folder, "kept"), "");
  await unpackModel(dir, m);
  expect(existsSync(join(folder, "kept"))).toBe(true);
  // A changed tar: unpacked afresh.
  await unpackModel(dir, { ...m, parts: [{ ...m.parts[0]!, sha256: "3".repeat(64) }] });
  expect([existsSync(join(folder, "kept")), existsSync(`${folder}.part`)]).toEqual([false, false]);
  // A tar that can't be read leaves no half folder behind.
  writeFileSync(join(dir, "bad.tar"), "not a tar");
  await expect(unpackModel(dir, { ...lamqModel, file: "bad.tar" })).rejects.toThrow("tar:");
  expect([existsSync(join(dir, "lamq", "bad")), existsSync(join(dir, "lamq", "bad.part"))]).toEqual([false, false]);
  // A link (to a file outside, or a hard link) isn't a model's file: refused, nothing left.
  tar(join(dir, "sym.tar"), (d) => symlinkSync("/etc/hosts", join(d, "config.json")));
  await expect(unpackModel(dir, { ...lamqModel, file: "sym.tar" })).rejects.toThrow("not a plain file");
  tar(join(dir, "hard.tar"), (d) => {
    writeFileSync(join(d, "a"), "x");
    linkSync(join(d, "a"), join(d, "b"));
  });
  await expect(unpackModel(dir, { ...lamqModel, file: "hard.tar" })).rejects.toThrow("not a plain file");
  expect(readdirSync(join(dir, "lamq")).sort()).toEqual(["m"]);
});

test("the runtime unpacks once from its download, its links kept; another build's folder goes", async () => {
  const dir = join(root, "install");
  mkdirSync(join(dir, "lamq-runtime", "old-build"), { recursive: true });
  const r: LamqRuntime = { build: "b1", sha256: "", sizeBytes: 1 };
  tar(join(dir, runtimeFile(r).file), runtime, "-czf");
  r.sha256 = sha(join(dir, runtimeFile(r).file));
  const bin = await installRuntime(dir, r);
  expect(bin).toBe(join(dir, "lamq-runtime", "b1", "bin", "lamq"));
  expect([existsSync(bin), existsSync(join(dir, "lamq-runtime", "b1", "bin", "python3"))]).toEqual([true, true]);
  expect(readdirSync(join(dir, "lamq-runtime"))).toEqual(["b1"]);
  writeFileSync(join(dir, "lamq-runtime", "b1", "kept"), "");
  await installRuntime(dir, r);
  expect(existsSync(join(dir, "lamq-runtime", "b1", "kept"))).toBe(true);
});

test("settings: lamq's own flags (temperature, top-p, a reasoning effort; none for off), never llama.cpp's", () => {
  expect(lamqArgs(lamqModel)).toEqual(["--reasoning-effort", "medium", "--temp", "0.6", "--top-p", "0.95"]);
  expect(lamqArgs({ ...lamqModel, settings: { reasoning: "off", reasoningEffort: "high" } })).toEqual(["--reasoning-effort", "none"]);
  expect(lamqArgs({ ...lamqModel, settings: undefined })).toEqual([]);
});

test("lamq serve: started by its runtime's Python, with the key, offline, our patch's switch, in its slots folder", async () => {
  const rt = join(root, "serve-rt");
  runtime(rt);
  const models = join(root, "serve-models");
  const folder = join(models, "lamq", "qwen4-lamq");
  mkdirSync(folder, { recursive: true });
  const slotsDir = join(models, "slots");
  const pidFile = join(models, "llama-server.pid");
  const l = await startLlama({
    binary: join(rt, "lamq", "bin", "lamq"),
    model: lamqModel,
    context: 65_536,
    file: folder,
    slotsDir,
    pidFile,
  });
  const ask = (key: string) =>
    fetch(`${l.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: "{}" }).then(
      (r) => r.status,
    );
  expect([await ask("wrong"), await ask(l.key)]).toEqual([401, 200]);
  const started = JSON.parse(
    readFileSync(join(models, "lamq", "fake-lamq.jsonl"), "utf8")
      .trim()
      .split("\n")[0]!,
  ) as {
    started: string[];
    singleClient?: string;
    offline?: string;
    cwd: string;
  };
  expect(started.started.join(" ")).toBe(
    `serve ${folder} --host 127.0.0.1 --port ${new URL(l.url).port} --context 65536 --max-batch 1 --model-id qwen4-lamq ` +
      `--global-kv q8_0 --prompt-cache 2 --prompt-cache-dir ${join(slotsDir, "lamq")} --reasoning-effort medium --temp 0.6 --top-p 0.95`,
  );
  expect([started.singleClient, started.offline]).toEqual(["1", "1"]);
  expect(started.cwd.endsWith("/slots")).toBe(true);
  // One a killed KrewBot left running is ours (it serves a model in our folder): stopped at the next start.
  stopLeftover(pidFile, models);
  expect(await l.exited).not.toBe(0);
}, 30_000);

test("chosen, a lamq model downloads with the runtime (one progress), loads on it, takes calls without slot fields, and Delete removes it all", async () => {
  const served = join(root, "served");
  mkdirSync(served, { recursive: true });
  tar(join(served, "q.tar"), files({ "config.json": "{}" }));
  tar(join(served, "q-table.tar"), files({ "ple_ngram.bin": "t" }));
  tar(join(served, "runtime.tar.gz"), runtime, "-czf");
  const size = (f: string) => readFileSync(join(served, f)).length;
  const model: LocalModelSpec = {
    ...lamqModel,
    id: "q",
    file: "q.tar",
    sha256: sha(join(served, "q.tar")),
    sizeBytes: size("q.tar"),
    parts: [{ file: "q-table.tar", sha256: sha(join(served, "q-table.tar")), sizeBytes: size("q-table.tar"), gpu: false }],
  };
  const requests: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const name = new URL(req.url).pathname.split("/").pop()!;
      requests.push(name);
      return existsSync(join(served, name)) ? new Response(Bun.file(join(served, name))) : new Response("", { status: 404 });
    },
  });
  const rt: LamqRuntime = {
    build: "b1",
    sha256: sha(join(served, "runtime.tar.gz")),
    sizeBytes: size("runtime.tar.gz"),
    url: `http://127.0.0.1:${srv.port}/runtime.tar.gz`,
  };
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${srv.port}/`;
  const dataDir = mkdtempSync(join(root, "data-"));
  const totals: number[] = [];
  let active = true;
  const box: { lm?: LocalModel } = {};
  const lm = new LocalModel({
    builtIn: { models: [model], tiers: [{ minMemoryGB: 24, model: "q" }] },
    dataDir,
    runsOn: () => "mac",
    active: () => active,
    modelId: () => "q",
    keepLoaded: () => true,
    context: () => 65_536,
    changed: () => {
      const d = box.lm?.info().download;
      if (d) totals.push(d.total);
    },
    binary: "/bin/true",
    lamqRuntime: rt,
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 64 * GB },
    first: () => true,
    activity() {},
  });
  try {
    box.lm = lm;
    lm.choose("q");
    const target = await lm.ready();
    expect(target.lamq).toBe(true);
    expect(requests.sort()).toEqual(["q-table.tar", "q.tar", "runtime.tar.gz"]);
    expect(new Set(totals)).toEqual(new Set([model.sizeBytes + model.parts![0]!.sizeBytes + rt.sizeBytes]));
    const models = join(dataDir, "models");
    expect(existsSync(join(models, "lamq", "q", "ple_ngram.bin"))).toBe(true);
    expect(existsSync(join(models, "lamq-runtime", "b1", "bin", "lamq"))).toBe(true);
    // A call: lamq keeps its own prompt snapshots, so none of llama-server's slot fields go with it.
    const res = await lm.gate.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        headers: { "x-opencode-session": "s1" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
      "/v1/chat/completions",
    );
    expect(res.status).toBe(200);
    await res.text();
    const log = readFileSync(join(models, "lamq", "fake-lamq.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(JSON.parse(log.at(-1)!)).toEqual({ request: { messages: [{ role: "user", content: "hi" }] } });
    // Deleted once another provider is in use: its tars, its folder and, the last lamq model gone, the runtime.
    active = false;
    lm.leave();
    await lm.delete("q");
    expect(readdirSync(models).filter((f) => /\.(tar|gz|part)$/.test(f) || f === "lamq-runtime")).toEqual([]);
    expect(readdirSync(join(models, "lamq")).filter((f) => !f.endsWith(".jsonl"))).toEqual([]);
  } finally {
    lm.stop();
    srv.stop(true);
    delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
  }
}, 30_000);

test("a private umask preserves the pinned oMLX executable bits inside a private directory", async () => {
  const dir = mkdtempSync(join(root, "private-"));
  const runtime = { engine: "omlx" as const, build: "strict", sha256: "", sizeBytes: 0, treeSha256: "" };
  const archive = join(dir, runtimeFile(runtime).file);
  let source = "";
  tar(
    archive,
    (src) => {
      source = join(src, "omlx");
      mkdirSync(join(source, "bin"), { recursive: true });
      const bin = join(source, "bin", "omlx");
      writeFileSync(bin, "#!/bin/sh\n");
      chmodSync(bin, 0o755);
    },
    "-czf",
  );
  runtime.sha256 = sha(archive);
  runtime.sizeBytes = statSync(archive).size;
  runtime.treeSha256 = await runtimeDigest(source);
  const old = process.umask(0o077);
  try {
    const binary = await installRuntime(dir, runtime);
    expect(statSync(binary).mode & 0o111).toBe(0o111);
    expect(statSync(join(dir, "omlx-runtime", runtime.build)).mode & 0o077).toBe(0);
    chmodSync(binary, 0o600);
    expect(await runtimeDigest(join(dir, "omlx-runtime", runtime.build))).not.toBe(runtime.treeSha256);
  } finally {
    process.umask(old);
  }
});
