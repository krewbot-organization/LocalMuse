// D235: a hosted assistant's server tells every device its Machine's size (the cloud's D233), so a guest, whose
// account doesn't list the assistant, sees its plan too. Off hosted there's no plan, so no size.
import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-size-"));
const before = process.env.FLY_VM_MEMORY_MB;
let t: TestServer | undefined;

afterEach(async () => {
  await t?.stop();
  t = undefined;
}, 30_000);
afterAll(() => {
  if (before === undefined) delete process.env.FLY_VM_MEMORY_MB;
  else process.env.FLY_VM_MEMORY_MB = before;
  rmSync(dir, { recursive: true, force: true });
});

test("hosted: server.info carries the Machine's size", async () => {
  process.env.FLY_VM_MEMORY_MB = "4096";
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  t = await startTestServer({ onMac: false, policyFile });
  const info = await t.host.call("server.info", {});
  expect(info.hosted).toBe(true);
  expect(info.size).toBe("plus");
}, 60_000);

test("off hosted: no size, whatever the machine", async () => {
  process.env.FLY_VM_MEMORY_MB = "4096";
  t = await startTestServer({ onMac: false });
  const info = await t.host.call("server.info", {});
  expect(info.hosted).toBe(false);
  expect(info.size).toBeUndefined();
}, 60_000);
