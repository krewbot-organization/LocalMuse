// The hosted storage folder's boot step (container/storage.sh): what it accepts from the cloud's file.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../../container/storage.sh");
const check = (file: Record<string, unknown>) => {
  const path = join(mkdtempSync(join(tmpdir(), "storage-")), "krewbot_files");
  writeFileSync(path, JSON.stringify(file));
  const r = Bun.spawnSync(["sh", SCRIPT, "--check"], { env: { KREWBOT_FILES_FILE: path, PATH: process.env.PATH! } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};
const FILE = {
  endpoint: "https://fly.storage.tigris.dev",
  bucket: "example-bucket",
  accessKeyId: "tid_eWgFsjELpIyQSuHOORFDySGJXWReXZybjQkrwHeGujprnGysVN",
  // Tigris's secrets are base64-ish: a + in one disabled the storage folder (found on staging, 2026-12-03).
  secretAccessKey: "tsec_ab+cd/ef-gh_ij=",
  quotaGb: 10,
};

test("a Tigris key with + / = is accepted", () => {
  expect(check(FILE)).toEqual({ code: 0, out: "storage: ok (example-bucket, 10 GiB)\n" });
});

test("what could break out of the shell or the bucket is refused", () => {
  expect(check({ ...FILE, secretAccessKey: "tsec_a'b" }).out).toContain("bad key");
  expect(check({ ...FILE, accessKeyId: "tid_$(id)" }).out).toContain("bad key");
  expect(check({ ...FILE, bucket: "../other" }).out).toContain("bad bucket");
  expect(check({ ...FILE, endpoint: "http://plain.example" }).out).toContain("bad endpoint");
  expect(check({ ...FILE, quotaGb: "10; rm" }).out).toContain("bad quota");
});

// The storage folder is encrypted with a key the cloud makes per assistant (base64 of its PEM).
const PEM = (await import("node:crypto"))
  .generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" });

test("with encryptKey the folder is formatted encrypted", () => {
  expect(check({ ...FILE, encryptKey: Buffer.from(PEM).toString("base64") })).toEqual({
    code: 0,
    out: "storage: ok (example-bucket, 10 GiB, encrypted)\n",
  });
});

test("an encryptKey that isn't a base64 private key is refused, not ignored", () => {
  expect(check({ ...FILE, encryptKey: "a$(id)" }).out).toContain("bad encryption key");
  expect(check({ ...FILE, encryptKey: Buffer.from("not a key").toString("base64") }).out).toContain("bad encryption key");
});

// Privacy (staging, 2026-12-04): juicefs format printed its settings, the bucket's access key ID with them, into the
// Machine's logs. Every juicefs step goes through jfs, whose output goes only to its root-only log.
test("juicefs's output never reaches stdout or stderr, only its log", () => {
  const script = readFileSync(SCRIPT, "utf8");
  // juicefs run as a command (a line's first word, after any VAR=value) anywhere but in jfs.
  const calls = script.split("\n").filter((l) => /^\s*(\w+=\S*\s+)*juicefs\s/.test(l));
  expect(calls).toEqual([]);
  expect(script).toMatch(/\bjfs format /);
  expect(script).toMatch(/\bjfs config /);
  expect(script).toMatch(/\bjfs mount /);

  const fn = /^jfs\(\) \{[\s\S]*?^\}$/m.exec(script)![0];
  const dir = mkdtempSync(join(tmpdir(), "jfs-"));
  writeFileSync(
    join(dir, "juicefs"),
    `#!/bin/sh\necho '{"Storage": "s3", "AccessKey": "${FILE.accessKeyId}"}'\necho "format: AccessKey ${FILE.accessKeyId}" >&2\n[ "$1" != fail ]\n`,
  );
  chmodSync(join(dir, "juicefs"), 0o755);
  const log = join(dir, "juicefs.log");
  const run = (arg: string) =>
    Bun.spawnSync(["sh", "-c", `LOG='${log}'\n${fn}\njfs ${arg}`], { env: { PATH: `${dir}:${process.env.PATH}` } });
  const ok = run("format");
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString() + ok.stderr.toString()).toBe("");
  const failed = run("fail");
  expect(failed.exitCode).not.toBe(0);
  expect(failed.stdout.toString() + failed.stderr.toString()).toBe(`storage: juicefs fail failed (see ${log})\n`);
  expect(readFileSync(log, "utf8")).toContain(FILE.accessKeyId);
  expect(statSync(log).mode & 0o077).toBe(0);
});

// A stop (Fly's SIGINT, or SIGTERM) killed the storage folder's JuiceFS and gocryptfs mid-write, and a torn index left
// the folder off for days (production, 2026-12-20). Hosted, the entrypoint (container/Dockerfile) stays the server's
// parent: on a stop it stops the server, and once the server is gone unmounts the folder and writes everything to disk.
const DOCKERFILE = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8").split("\n");
const first = DOCKERFILE.findIndex((l) => l.includes(`[ "\${1:-serve}" = serve ]; then`));
const block = DOCKERFILE.slice(first, DOCKERFILE.indexOf("    '  fi' \\", first) + 1)
  .map((l) => l.trim().replace(/^'/, "").replace(/' \\$/, "").replaceAll(`'"'"'`, "'"))
  .join("\n");

async function stopRun(server: string, signal?: "SIGINT" | "SIGTERM") {
  const d = mkdtempSync(join(tmpdir(), "entry-"));
  const log = join(d, "log");
  for (const [name, body] of [
    ["setpriv", server.replaceAll("LOG", log)],
    ["storage.sh", `echo "storage $*" >> ${log}`],
  ] as const) {
    writeFileSync(join(d, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(d, name), 0o755);
  }
  const script = block.replace("setpriv ", `${d}/setpriv `).replace("/opt/krewbot/bin/storage.sh", join(d, "storage.sh"));
  const p = Bun.spawn(["sh", "-c", `set -- serve\n${script}`], { env: { PATH: process.env.PATH!, KREWBOT_HOSTED: "1" } });
  const lines = () => (statSync(log, { throwIfNoEntry: false }) ? readFileSync(log, "utf8").trim().split("\n") : []);
  while (!lines().includes("started")) await Bun.sleep(20);
  if (signal) p.kill(signal);
  return { code: await p.exited, log: lines() };
}

test("hosted: a stop stops the server first, then unmounts the storage folder; the server's exit code is kept", async () => {
  const server = `echo started >> LOG\ntrap 'sleep 0.3; echo "server stopped" >> LOG; exit 7' TERM\nwhile :; do sleep 0.05; done`;
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    expect(await stopRun(server, signal)).toEqual({ code: 7, log: ["started", "server stopped", "storage --stop"] });
  // The server ending by itself (a restart it asked for): the folder is unmounted too.
  expect(await stopRun(`echo started >> LOG\nexit 3`)).toEqual({ code: 3, log: ["started", "storage --stop"] });
}, 20_000);
