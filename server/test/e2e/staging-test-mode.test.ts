// Test mode on a staging machine (cloud D102, D104): it comes only from the policy the cloud's `place`
// writes, only for a staging (or local) gateway; the scripted model answers turns from replies carried in
// the message itself, and the policy's short durations replace the production ones.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testModeRefusal, type PolicyTest } from "../../src/settings/settings-file.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { startFakeGateway, type FakeGateway } from "../support/fake-gateway.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const dirs: string[] = [];
const servers: TestServer[] = [];
const gateways: FakeGateway[] = [];

/** The files `place` gives a machine, its policy in test mode; `gatewayUrl` replaces the fake gateway's. */
async function stagingMachine(test: PolicyTest, gatewayUrl?: string) {
  const key = await generateIdentity();
  const gw = startFakeGateway({ aid: key.id, publicJwk: key.publicJwk, generation: 1, pendingGeneration: null });
  gateways.push(gw);
  const dir = mkdtempSync(join(tmpdir(), "krewbot-staging-"));
  dirs.push(dir);
  const files = { identityFile: join(dir, "identity"), policyFile: join(dir, "policy.json"), generationFile: join(dir, "generation") };
  writeFileSync(files.identityFile, JSON.stringify(await crypto.subtle.exportKey("jwk", key.privateKey)));
  writeFileSync(files.policyFile, JSON.stringify({ enforced: { gateway: { url: gatewayUrl ?? gw.url, idleMinutes: 15 } }, test }));
  writeFileSync(files.generationFile, "1\n");
  return { gw, files };
}

afterAll(async () => {
  for (const t of servers) await t.stop();
  for (const g of gateways) g.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}, 30_000);

describe("test mode on a staging machine", () => {
  test("allowed only when the gateway's host names staging or is this machine", () => {
    for (const ok of [
      "http://krewbot-staging-gateway.flycast:8080",
      "https://staging.krewbot.example",
      "http://127.0.0.1:9",
      "http://[::1]:9",
    ])
      expect(testModeRefusal(ok)).toBeUndefined();
    for (const no of ["https://gateway.krewbot.com", "http://[fdaa::3]:8080", "https://example.com/staging", undefined])
      expect(testModeRefusal(no)).toBeString();
  });

  test("a production gateway's machine refuses test mode: it doesn't start", async () => {
    const m = await stagingMachine({ scriptedModel: true }, "https://gateway.krewbot.com");
    await expect(startTestServer({ onMac: false, ...m.files })).rejects.toThrow(/test mode is only for staging/);
  }, 30_000);

  test("the scripted model answers a turn with the replies the message carries, through the real engine", async () => {
    const m = await stagingMachine({ scriptedModel: true });
    const t = await startTestServer({ onMac: false, ...m.files });
    servers.push(t);
    const replies = [
      { tools: [{ name: "Bash", input: { command: "echo scripted > staged.txt && cat staged.txt", description: "Write a file" } }] },
      { text: "Wrote the file on staging." },
    ];
    const reply = await t.ask(t.mainChatId, `Write it.\n<krewbot-test-replies>${JSON.stringify(replies)}</krewbot-test-replies>`);
    const tool = reply.parts.find((p) => p.type === "tool") as { output?: string; status?: string } | undefined;
    expect(tool).toMatchObject({ status: "done" });
    expect(tool!.output).toContain("scripted");
    expect(reply.parts.some((p) => p.type === "text" && p.text.includes("Wrote the file on staging."))).toBe(true);
    // Answered by the machine's own scripted model, not the harness's.
    expect(t.fake.mainRequests).toEqual([]);
  }, 90_000);

  test("the policy's short idle hands over to the gateway in seconds, not gateway.idleMinutes", async () => {
    const m = await stagingMachine({ idleSeconds: 2, heartbeatSeconds: 2 });
    // The check-in off: the harness never runs its timer, so in its daytime slots it would stay "due now" and
    // hold the hand-over (the test failed by time of day).
    const home = mkdtempSync(join(tmpdir(), "krewbot-staging-home-"));
    dirs.push(home);
    mkdirSync(join(home, "data"), { recursive: true });
    writeFileSync(join(home, "data", "settings.json"), JSON.stringify({ checkIn: { enabled: false } }));
    const started = Date.now();
    const t = await startTestServer({ onMac: false, home, ...m.files });
    servers.push(t);
    await until("the idle hand-over", () => m.gw.of("lm-idle").length > 0, 20_000);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);
});
