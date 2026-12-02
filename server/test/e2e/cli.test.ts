// The `krewbot` CLI as a person or an agent meets it (decisions of 2026-11-12, UX 16): help, a plain line
// when the server isn't running, the model's token without editing settings.json first, and expiry times
// with their zone.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../support/cli.ts";
import { REAL_TOKEN, readSecrets, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("help", () => {
  test("help, --help and -h list the commands; a command's --help says how to use it", async () => {
    for (const flag of ["help", "--help", "-h"]) {
      const r = await cli(t, [flag]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Usage: krewbot <command>");
      expect(r.out).toMatch(/relay\s+whether this assistant is on the KrewBot relay/);
    }
    const secret = await cli(t, ["secret", "--help"]);
    expect(secret.code).toBe(0);
    expect(secret.out).toContain("krewbot secret set model-token [--provider <provider>]");
    expect((await cli(t, ["help", "relay"])).out).toContain("krewbot relay status");
  });

  test("an unknown command says so and lists the real ones", async () => {
    for (const args of [["frobnicate"], ["help", "frobnicate"]]) {
      const r = await cli(t, args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("Unknown command: frobnicate");
      expect(r.err).toContain("Usage: krewbot <command>");
    }
  });

  test("a bare krewbot prints the help (the server is krewbot serve)", async () => {
    const r = await cli(t, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Usage: krewbot <command>");
    expect((await cli(t, ["push", "--help"])).out).toContain("The published KrewBot iPhone app needs none of this");
  });
});

test("with no server running, it says how to start one instead of a connection error", async () => {
  const empty = mkdtempSync(join(tmpdir(), "lm-cli-"));
  const p = Bun.spawn(["bun", "src/main.ts", "status"], {
    env: { ...process.env, KREWBOT_DATA_DIR: empty, KREWBOT_USER_DIR: empty, KREWBOT_PORT: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(1);
  expect(err.trim()).toMatch(/^KrewBot server isn't running\. Start it /);
  expect(err).not.toContain("ECONNREFUSED");
});

describe("secret set model-token", () => {
  test("without a provider in settings.json, the token's form says which; it never lands in the file", async () => {
    expect((await t.host.call("server.info", {})).model.provider).toBeUndefined();
    const r = await cli(t, ["secret", "set", "model-token"], `${REAL_TOKEN}\n`);
    expect(r.err).toBe("");
    expect(r.out).toContain("Model provider: claude-subscription.");
    expect((await t.host.call("server.info", {})).model.provider).toBe("claude-subscription");
    expect(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")).not.toContain(REAL_TOKEN);
    expect(readSecrets(t.dirs.dataDir)).toContain(REAL_TOKEN);
  });

  test("--provider picks one; a provider without a default model asks for --model", async () => {
    const noModel = await cli(t, ["secret", "set", "model-token", "--provider", "openai"], "sk-whatever-0123456789");
    expect(noModel.code).toBe(2);
    expect(noModel.err).toContain("OpenAI needs a model too: add --model <model>");
    const ok = await cli(t, ["secret", "set", "model-token", "--provider", "openai", "--model", "gpt-5"], "sk-whatever-0123456789");
    expect(ok.code).toBe(0);
    expect((await t.host.call("server.info", {})).model).toMatchObject({ provider: "openai", model: "gpt-5" });
    const bad = await cli(t, ["secret", "set", "model-token", "--provider", "nope"], "x");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--provider is one of: claude-subscription, anthropic");
  });

  test("nothing piped in saves nothing", async () => {
    const r = await cli(t, ["secret", "set", "tavily-key"], "");
    expect(r.code).toBe(2);
    expect(r.err).toContain("Nothing on stdin");
  });
});

test("the server's refusals come out as one line, not a stack", async () => {
  const r = await cli(t, ["passcode", "set"], "12");
  expect(r.code).toBe(2);
  expect(r.err.trim()).toBe("The passcode is 4 digits.");
  const ok = await cli(t, ["passcode", "set"], "1234\n");
  expect(ok.out).toContain("Passcode set.");
  const again = await cli(t, ["passcode", "set"], "5678\n");
  expect(again.code).toBe(1);
  expect(again.err).toContain("A passcode is set already.");
  expect(again.err).not.toContain("    at ");
});

test("push set-key checks its flags before reading stdin", async () => {
  const r = await cli(t, ["push", "set-key"]);
  expect(r.code).toBe(2);
  expect(r.err.trim()).toBe("Usage: krewbot push set-key --key-id <Key ID> --team-id <Team ID> < AuthKey_XXXXXXXXXX.p8");
  const empty = await cli(t, ["push", "set-key", "--key-id", "K", "--team-id", "T"], "");
  expect(empty.code).toBe(2);
  expect(empty.err).toContain("Nothing on stdin.");
});

test("status and relay status in plain words; the optional passcode is never a todo", async () => {
  t.app.services.passcode.reset();
  const r = await cli(t, ["status"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("      passcode: none (optional: krewbot passcode set)");
  expect(r.out).not.toMatch(/^todo\s+.*passcode/m);
  const relay = await cli(t, ["relay", "status"]);
  expect(relay.out).toContain("This assistant's ID: ");
  expect(relay.out).not.toMatch(/: (ready|error|off)\b/);
});

test("`krewbot pair` piped prints one code, its expiry with the time zone, and returns", async () => {
  const r = await cli(t, ["pair"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("krewbot://pair?");
  expect(r.out).toMatch(/It works once, until (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]+\./);
});
