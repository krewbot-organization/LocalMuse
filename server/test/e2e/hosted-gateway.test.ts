// A hosted machine and its gateway (the cloud's protocol, assistant → cloud): a real server
// booted on the files the cloud's `place` writes (its key, the policy naming the gateway, its generation),
// against a fake gateway that checks every envelope as the gateway does (test/support/fake-gateway.ts, held to
// the cloud's vectors). The up report, heartbeats, the idle hand-over with both due times and the last use, the
// parking answers, a resume, and a machine of an old generation going quiet.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PARK_NOTICE } from "../../src/core/parking.ts";
import { SHARED_ADD_DEVICE } from "../../src/devices/device-registry.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { GatewayClock } from "../../src/core/wake-clock.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { startFakeGateway, type FakeGateway } from "../support/fake-gateway.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { stays, until } from "../support/wait.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dirs: string[] = [];

/** A gateway and the files `place` would give its machine. */
async function machineFiles(generation: number, account?: { ownerHash: string }) {
  const key = await generateIdentity();
  const gw = startFakeGateway({ aid: key.id, publicJwk: key.publicJwk, generation, pendingGeneration: null });
  const dir = mkdtempSync(join(tmpdir(), "krewbot-machine-"));
  dirs.push(dir);
  const files = { identityFile: join(dir, "identity"), policyFile: join(dir, "policy.json"), generationFile: join(dir, "generation") };
  writeFileSync(files.identityFile, JSON.stringify(await crypto.subtle.exportKey("jwk", key.privateKey)));
  writeFileSync(
    files.policyFile,
    JSON.stringify({ enforced: { gateway: { url: gw.url, idleMinutes: 15 }, ...(account ? { account } : {}) } }),
  );
  writeFileSync(files.generationFile, `${generation}\n`);
  return { gw, files };
}

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("a hosted machine and its gateway", () => {
  let gw: FakeGateway;
  let t: TestServer;
  let schedule: { nextRunAt?: number };
  let approvalReminder: number;
  let ahead: number;
  const parkedSince = Math.floor(Date.now() / 1000) - 3600;
  const parksAt = Math.floor(Date.now() / 1000) + 14 * 86_400;

  beforeAll(async () => {
    const m = await machineFiles(4);
    gw = m.gw;
    // The gateway holds another list, signed a little after this machine's clock (several changes in one second
    // before a restart): the up report has to sign above it.
    gw.devices = ["x".repeat(43)];
    gw.devicesIat = ahead = Math.floor(Date.now() / 1000) + 30;
    // Parking: the gateway's answers carry the park state and date.
    gw.devicesAnswer = { parkedSince: parkedSince };
    gw.idleAnswer = { parksAt, parkNoticeAt: parksAt - 86_400 };
    // Heartbeats a second apart at least: each iat is a second above the last, and the gateway refuses one over 60 s ahead.
    t = await startTestServer({ onMac: false, ...m.files, idleMs: 4000, heartbeatMs: 1100 });
    await t.host.call("settings.setCheckIn", { enabled: false });
    // The person's own reminder, in two days; a waiting approval's 4-hour reminder (built in) comes first.
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    schedule = t.app.services.schedules.create({
      kind: "reminder",
      title: "Call Sam",
      chatId: t.mainChatId,
      timeZone: TZ,
      when: { at: `${day}T10:00` },
    });
    approvalReminder = t.app.services.approvals.queue(t.mainChatId, "mail_send", "hosted-gw", "Send the report").createdAt + 4 * 3600_000;
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
    gw?.stop();
  }, 30_000);

  test("on cold start the up report goes out, signed above the gateway's list, with this machine's generation", async () => {
    const [report] = await until("the up report", () => gw.of("lm-devices").length > 0 && gw.of("lm-devices"));
    expect(gw.refused).toContainEqual({ kind: "lm-devices", error: "stale" });
    expect(report).toMatchObject({ aid: gw.assistant.aid, generation: 4, dids: [] });
    expect(report!.iat).toBeGreaterThan(ahead);
    expect(gw.devices).toEqual([]);
    // The answer said it's parked.
    await until("parked", () => t.app.services.parking.parked());
  });

  test("while up, a heartbeat each interval, each newer than the last", async () => {
    await until("heartbeats", () => gw.of("lm-heartbeat").length >= 2);
    expect(gw.refused.filter((r) => r.kind === "lm-heartbeat")).toEqual([]);
  });

  test("idle: the hand-over names the next due time and, apart, the person's own next task; then no heartbeats", async () => {
    const [idle] = await until("the idle hand-over", () => gw.of("lm-idle").length > 0 && gw.of("lm-idle"), 20_000);
    expect(idle).toMatchObject({ aid: gw.assistant.aid, generation: 4, nextUserDueAt: Math.ceil(schedule.nextRunAt! / 1000) });
    expect(idle!.nextDueAt as number).toBeLessThanOrEqual(Math.ceil(approvalReminder / 1000));
    expect(idle!.nextDueAt as number).toBeLessThan(idle!.nextUserDueAt as number);
    // No message sent yet, so no use to count from; the answer's park date names when to tell the devices.
    expect(idle!.lastUseAt).toBeNull();
    expect(idle!.compaction).toMatchObject({ result: "small", reclaimedBytes: 0 });
    // The gateway saw the hand-over first; its answer (the park date) is kept once it's back (a slow machine: later).
    const parking = t.app.services.parking as unknown as { num(key: string): number | undefined };
    await until("the hand-over's answer", () => parking.num("parking.parksAt") !== undefined);
    expect(t.app.services.parking.noticeDueAt()).toBeUndefined(); // parked: nothing to say
    t.app.services.parking.upReported({});
    expect(t.app.services.parking.noticeDueAt()).toBe((parksAt - 86_400) * 1000);
    const beats = gw.of("lm-heartbeat").length + 1; // one may have been on its way
    await stays("heartbeating", () => gw.of("lm-heartbeat").length > beats, 2500);
  }, 30_000);
});

describe("a hosted machine resumed, then replaced", () => {
  let gw: FakeGateway;
  let t: TestServer;
  let skew = 0;
  let clock: GatewayClock;
  /**
   * A resume follows a hand-over the gateway took (the cloud suspends for nothing else): marked as taken, without
   * its goodnight, which would end the test's own connection.
   */
  const handedOver = () => ((clock as unknown as { mayBeSuspended: boolean }).mayBeSuspended = true);

  beforeAll(async () => {
    const m = await machineFiles(9);
    gw = m.gw;
    // The default clock with a wall clock the test moves, to fake the freeze of a suspend.
    t = await startTestServer({
      onMac: false,
      ...m.files,
      interfaces: {
        wakeClock: (d) =>
          (clock = new GatewayClock({
            ...d,
            idleMs: () => 600_000,
            heartbeatMs: 1100,
            now: () => Date.now() + skew,
            resumeCheckMs: 20,
            resumeJumpMs: 5000,
          })),
      },
    });
  }, 60_000);
  afterAll(async () => {
    await t?.stop();
    gw?.stop();
  }, 30_000);

  test("on resume the up report goes out again, though nothing changed", async () => {
    await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0); // up and settled
    const before = gw.of("lm-devices").length;
    handedOver();
    skew = 3_600_000;
    const reports = await until("the up report after the resume", () => gw.of("lm-devices").length > before && gw.of("lm-devices"));
    expect(reports.at(-1)).toMatchObject({ generation: 9, dids: [] });
  });

  test("Resumed at its notice time (the cloud's notice wake), it tells the devices at once; not a use, the park state kept", async () => {
    const { parking } = t.app.services;
    const now = Math.floor(Date.now() / 1000);
    parking.idleAnswered({ state: "suspending", parksAt: now + 600, parkNoticeAt: now - 1 });
    parking.upReported({ parkedSince: now - 86_400 }); // parked since earlier (placed, then used: see below)
    await t.host.call("devices.opened", {}); // an app came to the front, a use after that park
    const used = parking.lastUseAt();
    expect(parking.parked()).toBe(false);
    parking.idleAnswered({ state: "suspending", parksAt: now + 600, parkNoticeAt: now - 1 }); // the next hand-over's answer
    const alert = t.host.waitFor((e) => e.type === "alert" && e.title === PARK_NOTICE.title, 5000);
    handedOver();
    skew += 3_600_000;
    await alert; // within the resume check, not the minute's tick
    expect(parking.lastUseAt()).toBe(used);
    expect(parking.parked()).toBe(false);
    expect(parking.noticeDueAt()).toBeUndefined(); // once
  });

  test("once the gateway says another generation is current, this machine sends nothing more", async () => {
    await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0);
    gw.assistant.generation = 10; // a `place` swapped in a new machine
    await until("the refusal", () => gw.refused.some((r) => r.error === "stale_generation"));
    const seen = gw.messages.length + gw.refused.length;
    t.app.services.gatewayMirror.push(); // not even a device change
    await stays("sending", () => gw.messages.length + gw.refused.length > seen, 2500);
  });
});

describe("deleted with its account", () => {
  test("a goodbye answer: every device is told (an alert, and the main chat), then lm-goodbye, once", async () => {
    const { gw, files } = await machineFiles(1);
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100 });
    try {
      await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0);
      // The open apps also hear it as an event, which they remember (they stop trying to reach it).
      const deleted = t.host.waitFor((e) => e.type === "server.deleted", 20_000);
      const alert = t.host.waitFor((e) => e.type === "alert" && e.body === "This assistant was deleted with its account.", 20_000);
      gw.goodbye = true;
      await alert; // a notification on the open apps, pushed to the others
      await deleted;
      const [bye] = await until("the goodbye", () => gw.of("lm-goodbye").length > 0 && gw.of("lm-goodbye"));
      expect(bye).toMatchObject({ aid: gw.assistant.aid, generation: 1 });
      expect(typeof bye!.nonce).toBe("string");
      const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
      expect(JSON.stringify(messages)).toContain("This assistant was deleted with its account.");
      // Later heartbeats still answer goodbye: it's said once.
      const after = gw.of("lm-heartbeat").length;
      await until("another heartbeat", () => gw.of("lm-heartbeat").length > after);
      expect(gw.of("lm-goodbye")).toHaveLength(1);
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);

  test("A goodbye the gateway didn't take goes again on the next goodbye answer, fresh; the devices are told once", async () => {
    const { gw, files } = await machineFiles(1);
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100 });
    try {
      await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0);
      let alerts = 0;
      t.host.onEvent((e) => void (e.type === "alert" && e.body === "This assistant was deleted with its account." && alerts++));
      gw.failGoodbyes = 1;
      gw.goodbye = true;
      await until("the refused goodbye", () => gw.refused.some((r) => r.kind === "lm-goodbye"));
      const [bye] = await until("the goodbye again", () => gw.of("lm-goodbye").length > 0 && gw.of("lm-goodbye"));
      expect(typeof bye!.nonce).toBe("string");
      // A fresh nonce: the gateway had seen the first one, and would have refused it as replayed.
      expect(gw.refused).toEqual([{ kind: "lm-goodbye", error: "internal" }]);
      const after = gw.of("lm-heartbeat").length;
      await until("another heartbeat", () => gw.of("lm-heartbeat").length > after);
      expect(gw.of("lm-goodbye")).toHaveLength(1);
      expect(alerts).toBe(1);
      const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
      expect(JSON.stringify(messages).split("This assistant was deleted with its account.")).toHaveLength(2);
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);
});

describe("asked by the gateway", () => {
  test("out of this month's hours: the devices are told as for a refused wake, then the hand-over at once, though busy", async () => {
    const { gw, files } = await machineFiles(1);
    // A long idle window: only the gateway's ask can bring the hand-over.
    const t = await startTestServer({ onMac: false, ...files, idleMs: 600_000, heartbeatMs: 1100 });
    try {
      await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0);
      t.app.services.clock.hold("a long task");
      const text = "Monthly limit reached. Resets on Jan 1.";
      const alert = t.host.waitFor((e) => e.type === "alert" && e.body === text, 20_000);
      gw.heartbeatAnswer = { handOver: "hours", hours: { used: 290, budget: 232, resetsAt: Date.UTC(2027, 0, 1) / 1000 } };
      await alert;
      const [idle] = await until("the hand-over", () => gw.of("lm-idle").length > 0 && gw.of("lm-idle"), 20_000);
      expect(idle).toMatchObject({ aid: gw.assistant.aid, generation: 1 });
      expect(idle!.compaction).toBeUndefined();
      // Said goodnight: the devices are gone; the main chat holds the notice, once.
      const { messages } = t.app.services.chats.listMessages(t.mainChatId);
      expect(JSON.stringify(messages).split(text)).toHaveLength(2);
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);

  test("a passcode reset: forgotten as `krewbot passcode reset` does, said back on the next heartbeat", async () => {
    const { gw, files } = await machineFiles(1);
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100 });
    try {
      await t.host.call("passcode.set", { code: "1234" });
      expect(t.app.services.passcode.isSet).toBe(true);
      await until("a heartbeat", () => gw.of("lm-heartbeat").length > 0);
      gw.heartbeatAnswer = { passcodeReset: "reset-1" };
      await until("said back", () => gw.of("lm-heartbeat").some((c) => c.passcodeReset === "reset-1"), 20_000);
      expect(t.app.services.passcode.isSet).toBe(false);
      const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
      expect(JSON.stringify(messages)).toContain("The passcode was reset by KrewBot support.");
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);
});

describe("Add device on a hosted assistant", () => {
  test("Owner devices make codes; a guest's device (another Apple ID) can't, and is listed as a guest", async () => {
    const owner = "O".repeat(43);
    const { gw, files } = await machineFiles(1, { ownerHash: owner });
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100, pairingLocalOnly: false });
    try {
      const { devices, relay } = t.app.services;
      const real = relay.status.bind(relay);
      relay.status = () => ({ ...real(), url: "wss://relay.example", hosted: true });
      const phone = await t.connect(
        t.baseUrl,
        (await devices.pair((await devices.createPairingCode()).code, "Lee's iPhone", "iphone")).token,
      );
      expect((await phone.call("pairing.create", {})).code).toBeTruthy();
      // A friend's Mac and iPhone, in by invites signed in with their own Apple ID.
      const guest = "G".repeat(43);
      const friends = await Promise.all(
        (["mac", "iphone"] as const).map(async (platform) => {
          const { token, device } = await devices.pair((await devices.createPairingCode()).code, `Sam's ${platform}`, platform);
          devices.setAccount(device.id, { oh: guest, joinedVia: "invite", joinIat: 1 });
          devices.setAppleEmail(device.id, "sam@privaterelay.appleid.com", true);
          return t.connect(t.baseUrl, token);
        }),
      );
      for (const f of friends) await expect(f.call("pairing.create", {})).rejects.toThrow(SHARED_ADD_DEVICE);
      const listed = (await phone.call("devices.list", {})).devices;
      expect(
        listed
          .filter((d) => d.role === "guest")
          .map((d) => [d.name, d.email, d.emailPrivate])
          .sort(),
      ).toEqual([
        ["Sam's iphone", "sam@privaterelay.appleid.com", true],
        ["Sam's mac", "sam@privaterelay.appleid.com", true],
      ]);
      expect(listed.find((d) => d.name === "Lee's iPhone")).toMatchObject({ role: "owner" });
      expect(listed.find((d) => d.name === "Lee's iPhone")?.shared).toBeUndefined();
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);

  test("a paired Mac or iPhone makes a pairing code; its link is relay only, with a ticket", async () => {
    const { gw, files } = await machineFiles(1);
    // pairing.localOnly off, as on a real Machine: main's "no home-only codes" check (#3) must take the gateway's
    // registration as the route, not ask a hosted assistant to `krewbot relay register` (the rebase's staging bug).
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100, pairingLocalOnly: false });
    try {
      const { devices, relay } = t.app.services;
      expect(devices.pairingOffReason).toBeUndefined(); // later devices pair like on any assistant
      // A Mac that came with the invite (paired here directly: the invite's relay path is the cloud's tests').
      const mac = await t.connect(t.baseUrl, (await devices.pair((await devices.createPairingCode()).code, "Ann's Mac", "mac")).token);
      const phone = await t.connect(
        t.baseUrl,
        (await devices.pair((await devices.createPairingCode()).code, "Ann's iPhone", "iphone")).token,
      );
      // Its gateway's relay registration isn't up: no link with the machine's own addresses instead.
      await expect(mac.call("pairing.create", {})).rejects.toThrow(/can't be reached through KrewBot right now/);
      const real = relay.status.bind(relay);
      relay.status = () => ({ ...real(), url: "wss://relay.example", hosted: true });
      const { link } = await mac.call("pairing.create", {});
      const q = new URL(link).searchParams;
      const payload = decodePairingLink(link);
      expect(payload.addresses).toEqual([]);
      expect(q.get("t")).toBeTruthy(); // the relay ticket
      expect(q.get("a")).toBe(gw.assistant.aid);
      expect(decodePairingLink((await phone.call("pairing.create", {})).link).addresses).toEqual([]); // relay only, no addresses
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);

  test("2026-11-23: the guided setup on a hosted assistant talking from an iPhone never offers the iPhone or says Mac", async () => {
    const { gw, files } = await machineFiles(1);
    const t = await startTestServer({ onMac: false, ...files, heartbeatMs: 1100, pairingLocalOnly: false });
    try {
      const { devices } = t.app.services;
      // A Mac is paired too: only the device the message came from says they're on the iPhone.
      await devices.pair((await devices.createPairingCode()).code, "Ann's Mac", "mac");
      const phone = await t.connect(
        t.baseUrl,
        (await devices.pair((await devices.createPairingCode()).code, "Ann's iPhone", "iphone")).token,
      );
      t.fake.enqueue({ text: "ok" });
      await phone.call("messages.send", { chatId: t.mainChatId, text: "I connected Google Calendar" });
      await t.app.services.turns.idle(t.mainChatId);
      const system = JSON.stringify(t.fake.mainRequests.at(-1)!.body.system);
      expect(system).toContain("right now from their iPhone");
      expect(system).toContain("in the KrewBot cloud");
      expect(system).toContain("never at home or on their Mac");
      expect(system).not.toContain("right now from their Mac");
      // The guided setup's steps (krewbot_status lists them) leave out the iPhone they're on.
      expect(t.app.services.setupSteps()).toEqual(["mail and calendar", "web search"]);
    } finally {
      await t.stop();
      gw.stop();
    }
  }, 30_000);
});

for (const provider of ["anthropic", "claude-subscription"] as const)
  test(
    provider + " hosted idle handover compacts SQLite and sends the measured savings in the signed request",
    async () => {
      const { gw, files } = await machineFiles(1);
      const t = await startTestServer({ onMac: false, ...files, provider, idleMs: 2000 });
      try {
        const { db, clock } = t.app.services;
        const release = clock.hold("fixture");
        try {
          t.fake.enqueue({ text: "Keep this reply across maintenance." });
          await t.ask(t.mainChatId, "Save a test reply");
          await t.app.services.turns.idle(t.mainChatId);
          t.app.services.turns.forget(t.mainChatId);
          db.run("CREATE TABLE scratch (x BLOB)");
          for (let i = 0; i < 66; i++) db.run("INSERT INTO scratch VALUES(zeroblob(1048576))");
          db.run("DROP TABLE scratch");
        } finally {
          release();
        }
        const [idle] = await until("signed maintenance result", () => gw.of("lm-idle").length > 0 && gw.of("lm-idle"), 30_000);
        const report = idle!.compaction as { result: string; reclaimedBytes: number };
        expect(report.result).toBe("compacted");
        expect(report.reclaimedBytes).toBeGreaterThanOrEqual(64 * 1024 * 1024);
        expect(JSON.stringify(t.app.services.chats.listMessages(t.mainChatId))).toContain("Keep this reply across maintenance.");
      } finally {
        await t.stop();
        gw.stop();
      }
    },
    45_000,
  );
