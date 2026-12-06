// A hosted assistant woken for a scheduled task gives its Mac a moment to connect (decision of 2026-11-12,
// "relay watch"): the Mac app watches the relay while it's away and connects when the assistant comes up, so the
// task can use the Mac tools. Real servers: one hosted (gateway.url set by its policy), one not.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pairDevice, decodePairingLink, type LocalMuseClient } from "../../src/client/client.ts";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { MAC_ARRIVAL_WAIT_MS } from "../../src/mac/mac-arrival.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const NY = "America/New_York";
let now = localToInstant("2026-11-12T10:00", NY);
let hosted: TestServer;
let plain: TestServer;
let macToken: string;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-policy-"));
  const policyFile = join(dir, "policy.json");
  // Nothing listens there: the wake clock is the in-process one, so nothing asks it to suspend the machine.
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  const common = { onMac: false, clock: () => now, interfaces: { wakeClock: () => new InProcessClock() } };
  [hosted, plain] = await Promise.all([startTestServer({ ...common, policyFile }), startTestServer(common)]);
  // A Mac app paired with the hosted assistant, connected once and then away (dozing, watching the relay).
  // A hosted server takes no pairing codes (devices come through the gateway): add the Mac's device directly.
  const devices = hosted.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  macToken = (await devices.addDevice("Alex's Mac", "mac", false)).token;
  (await hosted.connect(hosted.baseUrl, macToken)).close();
}, 60_000);
afterAll(async () => {
  await Promise.all([hosted?.stop(), plain?.stop()]);
}, 30_000);

/** Makes a one-time task due now, ticks the schedules and says how long the run took to start. */
async function runTask(t: TestServer, during?: () => Promise<void>): Promise<number> {
  now = localToInstant("2026-11-12T10:00", NY);
  const title = `Check my reminders ${Math.random()}`;
  t.app.services.schedules.create({
    kind: "task",
    title,
    prompt: "Check my reminders",
    chatId: t.mainChatId,
    timeZone: NY,
    when: { at: "2026-11-12T11:00" },
  });
  now = localToInstant("2026-11-12T11:00", NY);
  t.fake.enqueue(() => ({ text: "Done." }));
  const started = Date.now();
  const running = t.host.waitFor(
    (e) =>
      e.type === "message.upserted" &&
      e.message.author === "system" &&
      e.message.parts.some((p) => p.type === "text" && p.text.includes(title)),
    30_000,
  );
  const tick = t.app.services.schedules.tick();
  await during?.();
  await running;
  const took = Date.now() - started;
  await tick;
  return took;
}

describe("a scheduled run on a hosted assistant waits for its Mac", () => {
  test("the Mac connects and registers its tools: the run starts then, well before the wait is over", async () => {
    let mac: LocalMuseClient | undefined;
    const took = await runTask(hosted, async () => {
      await Bun.sleep(300);
      mac = await hosted.connect(hosted.baseUrl, macToken);
      await mac.call("mac.register", { tools: ["mac_reminders_list"] });
    });
    mac?.close();
    for (const end = Date.now() + 5000; hosted.app.services.mac.connected && Date.now() < end;) await Bun.sleep(20);
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(MAC_ARRIVAL_WAIT_MS - 1000);
  }, 60_000);

  test("no Mac comes: the run starts after the wait", async () => {
    const took = await runTask(hosted);
    expect(took).toBeGreaterThanOrEqual(MAC_ARRIVAL_WAIT_MS - 100);
  }, 60_000);

  test("not hosted: no wait", async () => {
    const { link } = await plain.host.call("pairing.create", {});
    const token = (await pairDevice(plain.baseUrl, decodePairingLink(link).code, "Alex's Mac", "mac")).token;
    (await plain.connect(plain.baseUrl, token)).close();
    expect(await runTask(plain)).toBeLessThan(2000);
  }, 60_000);
});
