// The local-models-manifest workflow's script: the repo's list has no channel or serial, a published model's file
// never changes under its id, each publish is stamped for its channel with a higher serial, and only dev's manifest is
// promoted.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import builtIn from "../../src/runtime/local/local-models.json";

const dir = mkdtempSync(join(tmpdir(), "lm-script-"));
const script = join(import.meta.dir, "../../scripts/local-models-manifest.ts");
const write = (name: string, value: unknown) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
};
function run(...args: string[]) {
  const r = Bun.spawnSync(["bun", script, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("the repo's list: every entry read, no channel or serial, a source for each file", () => {
  const ok = run("check", write("repo.json", builtIn));
  // One line per file: a split model's parts each have theirs (the R2 checks read every one).
  const files = builtIn.models.reduce((n, m) => n + 1 + ((m as { parts?: unknown[] }).parts?.length ?? 0), 0);
  expect([ok.code, ok.out.trim().split("\n").length]).toEqual([0, files]);
  const stamped = run("check", write("stamped.json", { ...builtIn, channel: "dev", serial: 1 }));
  expect([stamped.code, stamped.err]).toEqual([1, expect.stringContaining("stamped by CI")]);
  const sources = JSON.parse(run("sources", write("repo.json", builtIn)).out) as Array<{ file: string; url: string }>;
  // Every file, a split model's parts too, each from its own source.
  expect(sources.map((s) => s.file)).toEqual(
    builtIn.models.flatMap((m) => [m.file, ...((m as { parts?: Array<{ file: string }> }).parts ?? []).map((p) => p.file)]),
  );
  expect(sources.every((s) => s.url.startsWith("https://huggingface.co/"))).toBe(true);
});

test("Recommended's picks name only listed models: one naming another model fails the check", () => {
  const unlisted = { ...builtIn, recommended: [...builtIn.recommended, { minMemoryGB: 128, model: "not-listed", context: 65_536 }] };
  const r = run("check", write("unlisted.json", unlisted));
  expect([r.code, r.err]).toEqual([
    1,
    expect.stringContaining(`recommended[${builtIn.recommended.length}]: not-listed isn't a listed model`),
  ]);
});

test("a published model's file or SHA-256 can't change under its id; a new id can", () => {
  const published = write("published.json", builtIn);
  const [first, ...rest] = builtIn.models;
  expect(run("unchanged", write("same.json", builtIn), published).code).toBe(0);
  const sha = run("unchanged", write("sha.json", { ...builtIn, models: [{ ...first, sha256: "f".repeat(64) }, ...rest] }), published);
  expect([sha.code, sha.err]).toEqual([1, expect.stringContaining(`${first!.id}: `)]);
  const file = run("unchanged", write("file.json", { ...builtIn, models: [{ ...first, file: "other.gguf" }, ...rest] }), published);
  expect(file.code).toBe(1);
  const newId = { ...first, id: "new-id", file: "other.gguf", sha256: "f".repeat(64) };
  expect(run("unchanged", write("new.json", { ...builtIn, models: [newId, ...rest] }), published).code).toBe(0);
});

test("stamped for its channel with a serial above the published one; only dev's is promoted", () => {
  const repo = write("repo.json", builtIn);
  const out = join(dir, "out.json");
  expect(run("stamp", repo, out, "dev").code).toBe(0);
  const dev = JSON.parse(readFileSync(out, "utf8")) as { channel: string; serial: number; models: unknown };
  expect([dev.channel, dev.serial >= Math.floor(Date.now() / 1000) - 5, dev.models]).toEqual(["dev", true, builtIn.models]);
  // A published serial ahead of the clock: one above it.
  expect(run("stamp", repo, out, "dev", write("ahead.json", { serial: 9e12 })).code).toBe(0);
  expect((JSON.parse(readFileSync(out, "utf8")) as { serial: number }).serial).toBe(9e12 + 1);
  // Promoting: dev's models for beta.
  const devFile = write("dev.json", dev);
  expect(run("stamp", devFile, out, "beta").code).toBe(0);
  const beta = JSON.parse(readFileSync(out, "utf8")) as { channel: string; models: unknown };
  expect([beta.channel, beta.models]).toEqual(["beta", builtIn.models]);
  // Not the repo's file, nor another channel's, for beta or prod.
  expect(run("stamp", repo, out, "prod").code).toBe(1);
  expect(run("stamp", write("b.json", beta), out, "prod").code).toBe(1);
});
