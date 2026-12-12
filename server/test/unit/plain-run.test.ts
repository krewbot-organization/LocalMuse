import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLAIN_OUTPUT_CAP, PlainRuns, StreamMask, curlEnv } from "../../src/vault/plain-run.ts";
import { CURL_ARGS, SYSTEM_BIN, plainConfig, readPlainSend } from "../../src/vault/plain-send.ts";

describe("StreamMask", () => {
  test("a value split anywhere across chunks is masked; the rest comes out as it went in", () => {
    const value = "s3cr3t-value";
    const text = Buffer.concat([
      Buffer.from("head "),
      Buffer.from([0, 255, 1]),
      Buffer.from(`${value} mid ${value}`),
      Buffer.from(" tail"),
    ]);
    for (let a = 0; a <= text.length; a++)
      for (let b = a; b <= text.length; b += 3) {
        const m = new StreamMask([value, "s3cr"]);
        const out = Buffer.concat([m.push(text.subarray(0, a)), m.push(text.subarray(a, b)), m.push(text.subarray(b)), m.end()]);
        expect(out).toEqual(Buffer.concat([Buffer.from("head "), Buffer.from([0, 255, 1]), Buffer.from("•••• mid •••• tail")]));
      }
  });
});

describe("PlainRuns", () => {
  const value = "v4lue-for-test";
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let runs: PlainRuns;
  const bodies: string[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/big") return new Response(new Uint8Array(PLAIN_OUTPUT_CAP + 1024 * 1024).fill(120));
        if (url.pathname === "/slow") return held.then(() => new Response("slow\n"));
        if (url.pathname === "/body") return req.text().then((b) => (bodies.push(b), new Response("ok\n")));
        if (url.pathname === "/fail") return new Response(`no: ${req.headers.get("x-token")}`, { status: 500 });
        return new Response(`token=${req.headers.get("x-token")}\n`);
      },
    });
    dir = mkdtempSync(join(tmpdir(), "plain-run-"));
    runs = new PlainRuns(join(dir, "runs"));
  });
  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const send = async (command: string, cwd = dir) => {
    const s = readPlainSend(command)!;
    const run = runs.start({ config: plainConfig(s, () => value), mask: [value], cwd, env: curlEnv() });
    await run.done;
    const p = Bun.spawnSync(["/bin/sh", "-c", run.command]);
    return { out: p.stdout.toString(), code: p.exitCode };
  };

  test("the reply is masked, curl's exit code is the command's, and -o writes in the call's folder", async () => {
    expect(await send(`curl -s -H 'X-Token: {{vault:k}}' ${server.url}echo`)).toEqual({ out: "token=••••\n", code: 0 });
    expect(await send(`curl -sf -H 'X-Token: {{vault:k}}' ${server.url}fail`)).toEqual({ out: "", code: 22 });
    expect(await send(`curl -s -o got.txt -H 'X-Token: {{vault:k}}' ${server.url}echo`)).toEqual({ out: "", code: 0 });
    // A file the agent asked for is its own, as before: not masked.
    expect(readFileSync(join(dir, "got.txt"), "utf8")).toBe(`token=${value}\n`);
  });

  // A data file that's a link to stdin: curl reads it after every other line of its config (or, on a Mac, can't open
  // it then, and stops).
  test("a data file linked to stdin gets none of the config's values", async () => {
    symlinkSync("/dev/stdin", join(dir, "x"));
    const command = `curl -s ${server.url}body -d @x -H 'X-Pad: ${"p".repeat(9000)}' -H 'X-Token: {{vault:k}}'`;
    expect((await send(command)).out).not.toContain(value);
    // Bun's stdin is a socket, which /dev/stdin can't open on Linux: the same config through a pipe.
    const piped = Bun.spawn(["/bin/sh", "-c", `/bin/cat | ${SYSTEM_BIN}/curl ${CURL_ARGS.join(" ")}`], {
      cwd: dir,
      stdin: Buffer.from(plainConfig(readPlainSend(command)!, () => value)),
      stdout: "ignore",
      stderr: "ignore",
    });
    await piped.exited;
    for (const b of bodies) expect(b).not.toContain(value);
  });

  // As in the engine's shell (2>&1): curl's output and its errors and meter go to one pipe, in the order curl writes
  // them, never interleaved by when each pipe is read.
  test.skipIf(process.platform !== "linux")("curl's output and errors share one pipe", async () => {
    const cwd = mkdtempSync(join(dir, "fds-"));
    const run = runs.start({ config: `url = "${server.url}slow"\n`, mask: [value], cwd, env: curlEnv() });
    let fds: string[] = [];
    for (let i = 0; i < 50 && !fds.length; i++) {
      await Bun.sleep(100);
      for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p)))
        try {
          if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "curl" && readlinkSync(`/proc/${pid}/cwd`) === cwd)
            fds = [readlinkSync(`/proc/${pid}/fd/1`), readlinkSync(`/proc/${pid}/fd/2`)];
        } catch {
          // gone
        }
    }
    release();
    await run.done;
    expect(fds.length).toBe(2);
    expect(fds[1]).toBe(fds[0]!);
  });

  test("a reply over the cap is stopped, with what to do instead", async () => {
    const { out, code } = await send(`curl -s -H 'X-Token: {{vault:k}}' ${server.url}big`);
    expect(code).toBe(1);
    expect(out.length).toBeLessThan(PLAIN_OUTPUT_CAP + 2 * 1024 * 1024);
    expect(out.endsWith("save it to a file with -o, then read the part you need.\n")).toBe(true);
  }, 60_000);
});
