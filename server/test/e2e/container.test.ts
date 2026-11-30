import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverWelcome } from "../../src/cli/welcome.ts";
import { pairDevice } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ onMac: false, configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

/** What serverWelcome prints, and the pairing link in it. */
async function welcome(where: "container" | "vps" = "container"): Promise<string> {
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    // The test's data folder stands in for the image's /data; a VPS keeps it anywhere else.
    const containerDataDir = where === "container" ? t.dirs.dataDir : "/data";
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, sleep: async () => {}, containerDataDir });
  } finally {
    spy.mockRestore();
  }
  return out.join("");
}

describe("the container", () => {
  test("prints a pairing QR and link at start; the first iPhone to pair sets it up", async () => {
    const printed = await welcome();
    expect(printed).toContain("isn't a mounted volume");
    // Outside the container (a VPS), a plain data folder is fine: no Docker advice.
    const onVps = await welcome("vps");
    expect(onVps).not.toContain("mounted volume");
    expect(onVps).not.toContain("docker exec");
    expect(printed).toContain("▄");
    // S4: the code lasts 24 hours, said with its date, time and zone; each start drops the codes printed before.
    expect(printed).toMatch(/It works once, until [A-Z][a-z]{2} \d{1,2},? (at )?\d{1,2}:\d{2} [AP]M \S+\./);
    const stale = decodePairingLink(printed.match(/krewbot:\/\/pair\S+/)![0]).code;
    const link = onVps.match(/krewbot:\/\/pair\S+/)![0];
    const open = t.app.services.db.query("SELECT expires_at FROM pairing_codes").all() as { expires_at: number }[];
    expect(open).toHaveLength(1);
    expect(Math.abs(open[0]!.expires_at - (Date.now() + 24 * 3_600_000))).toBeLessThan(60_000);
    await expect(pairDevice(t.baseUrl, stale, "Old QR", "iphone")).rejects.toThrow("expired or was already used");

    const { token } = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Lee's iPhone", "iphone");
    const phone = await t.connect(t.baseUrl, token);
    expect((await phone.call("server.info", {})).setupDone).toBe(false);
    await phone.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    await phone.call("settings.setAssistantName", { name: "Muse" });
    await phone.call("passcode.set", { code: "2468" });
    t.fake.enqueue({ text: "Hi, I'm Muse." });
    expect((await phone.call("setup.finish", {})).info.setupDone).toBe(true);
    const { messages } = await phone.call("messages.list", { chatId: t.mainChatId });
    expect(messages.some((m) => m.author === "agent" && textOf(m) === "Hi, I'm Muse.")).toBe(true);

    // Started again, it says how to add another device instead of printing a code.
    expect(await welcome()).toContain("1 device paired. To add another, run: krewbot pair");
  }, 90_000);

  test("works with full access (no sandbox), its own device is the server, and a phone can do critical changes", async () => {
    const info = await t.host.call("server.info", {});
    expect(info.fullAccess).toBe(true);
    await expect(t.host.call("settings.setFullAccess", { enabled: false })).rejects.toThrow("always works with full access");
    expect((await t.host.call("devices.list", {})).devices.find((d) => d.isHost)).toMatchObject({ name: "This server", platform: "cli" });

    const phoneDevice = (await t.host.call("devices.list", {})).devices.find((d) => d.platform === "iphone")!;
    expect(phoneDevice).toBeDefined();
    const { link } = await t.host.call("pairing.create", {});
    const phone = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, decodePairingLink(link).code, "iPad", "iphone")).token);
    // No Mac host to do it on: a phone does it, with one tap (decision 12: the passcode only locks the app).
    expect((await phone.call("connections.disconnect", { id: "imap" })).connection).toMatchObject({ id: "imap" });
  }, 60_000);

  test("the agent works in its folders inside the data folder, but the private files stay off-limits", async () => {
    const ws = join(t.dirs.dataDir, "files", "workspace");
    t.fake.enqueue(
      { tools: [{ name: "Write", input: { file_path: join(ws, "note.txt"), content: "hello" } }] },
      (req) => ({
        text: `write: ${req.toolResults[0]!.isError ? req.toolResults[0]!.text : "ok"}`,
        tools: [{ name: "Bash", input: { command: `cat ${join(t.dirs.dataDir, "secrets.json")}` } }],
      }),
      (req) => ({ text: `read: ${req.toolResults[0]!.isError ? "denied" : "ok"}` }),
    );
    expect(textOf(await t.ask(t.mainChatId, "write a note"))).toBe("write: okread: denied");
    expect(readFileSync(join(ws, "note.txt"), "utf8")).toBe("hello");
  }, 90_000);

  test("secrets are encrypted at rest", () => {
    const file = readFileSync(join(t.dirs.dataDir, "secrets.json"), "utf8");
    expect(file).not.toContain(REAL_TOKEN);
    expect(file).not.toContain("GOCSPX-example");
    expect(JSON.parse(file).v).toBe(1);
  });
});
