// Run on this Mac with lamq (LookAtMyQuant's MLX runtime) as a model's engine: its tars unpacked into one folder
// (again only when one changed), `lamq serve` started by its environment's Python with the model's settings, the key
// (on /health too) and our single-client patch's switch, and the folder deleted with the model.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lamqFolder, startLlama, unpackLamq } from "../../src/runtime/local/llama-server.ts";
import { settingsArgs, type LocalModelSpec } from "../../src/runtime/local/models.ts";

const root = mkdtempSync(join(tmpdir(), "krewbot-lamq-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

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

/** A tar of `files` (name → text) at `path`. */
function tar(path: string, files: Record<string, string>) {
  const src = mkdtempSync(join(root, "src-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(src, name), text);
  const p = Bun.spawnSync(["tar", "-cf", path, "-C", src, ...Object.keys(files)]);
  expect(p.exitCode).toBe(0);
}

test("its tars unpack into one folder, again only when a SHA-256 changed", async () => {
  const dir = join(root, "models");
  mkdirSync(dir, { recursive: true });
  tar(join(dir, "m.tar"), { "config.json": "{}", "layer_00.safetensors": "w" });
  tar(join(dir, "m-table.tar"), { "ple_ngram.bin": "t" });
  const tars = [
    { path: join(dir, "m.tar"), sha256: "1".repeat(64) },
    { path: join(dir, "m-table.tar"), sha256: "2".repeat(64) },
  ];
  const folder = await unpackLamq(tars);
  expect(folder).toBe(lamqFolder(join(dir, "m.tar")));
  expect(["config.json", "layer_00.safetensors", "ple_ngram.bin"].map((f) => existsSync(join(folder, f)))).toEqual([true, true, true]);
  // Unchanged: left as it is (a file added since stays).
  writeFileSync(join(folder, "kept"), "");
  await unpackLamq(tars);
  expect(existsSync(join(folder, "kept"))).toBe(true);
  // A changed tar: unpacked afresh.
  await unpackLamq([tars[0]!, { ...tars[1]!, sha256: "3".repeat(64) }]);
  expect([existsSync(join(folder, "kept")), existsSync(`${folder}.part`)]).toEqual([false, false]);
  // A tar that can't be read leaves no half folder behind.
  writeFileSync(join(dir, "bad.tar"), "not a tar");
  await expect(unpackLamq([{ path: join(dir, "bad.tar"), sha256: "4".repeat(64) }])).rejects.toThrow("tar:");
  expect([existsSync(join(dir, "bad")), existsSync(join(dir, "bad.part"))]).toEqual([false, false]);
});

test("settings: lamq's own flags (temperature, top-p, a reasoning effort; none for off), never llama.cpp's", () => {
  expect(settingsArgs(lamqModel)).toEqual(["--reasoning-effort", "medium", "--temp", "0.6", "--top-p", "0.95"]);
  expect(settingsArgs({ ...lamqModel, settings: { reasoning: "off", reasoningEffort: "high" } })).toEqual(["--reasoning-effort", "none"]);
  expect(settingsArgs({ ...lamqModel, settings: undefined })).toEqual([]);
});

test("lamq serve: started by its environment's Python, with the key, offline, our patch's switch, in its slots folder", async () => {
  // A lamq environment: bin/lamq (the fake) and bin/python, which runs it as the real one runs its entry script.
  const env = join(root, "env", "bin");
  mkdirSync(env, { recursive: true });
  writeFileSync(join(env, "lamq"), readFileSync(join(import.meta.dir, "../support/fake-lamq.ts")));
  writeFileSync(join(env, "python"), `#!/bin/sh\n[ "$1" = "-I" ] && shift\nexec "${process.execPath}" "$@"\n`);
  chmodSync(join(env, "python"), 0o755);
  const folder = join(root, "models", "qwen4-lamq");
  mkdirSync(folder, { recursive: true });
  const slotsDir = join(root, "slots");
  const l = await startLlama({ binary: join(env, "lamq"), model: lamqModel, context: 65_536, file: folder, slotsDir });
  const ask = (key: string) =>
    fetch(`${l.url}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: "{}" }).then((r) => r.status);
  expect([await ask("wrong"), await ask(l.key)]).toEqual([401, 200]);
  l.stop();
  await l.exited;
  const started = JSON.parse(readFileSync(join(root, "models", "fake-lamq.jsonl"), "utf8").trim().split("\n").at(-1)!) as {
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
}, 30_000);
