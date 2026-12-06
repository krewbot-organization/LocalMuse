// What differs between a server on the user's Mac and one with no Mac (a container, a VPS, a cloud VM),
// design §1, §9, §13, §14, §17. Both kinds run here side by side, whatever this machine is, so the
// differences stay pinned however the server learns which kind it is.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let mac: TestServer;
let server: TestServer;

beforeAll(async () => {
  [mac, server] = await Promise.all([startTestServer(), startTestServer({ onMac: false })]);
}, 60_000);
afterAll(async () => {
  await Promise.all([mac?.stop(), server?.stop()]);
}, 30_000);

const reminders = async (t: TestServer) => (await t.host.call("connections.list", {})).connections.find((c) => c.id === "apple_reminders")!;

describe("a server on the user's Mac", () => {
  test("says so, and its own device is the Mac", async () => {
    const info = await mac.host.call("server.info", {});
    expect(info.headless).toBe(false);
    const host = (await mac.host.call("devices.list", {})).devices.find((d) => d.isHost)!;
    expect(host).toMatchObject({ name: "This Mac", platform: "mac" });
  });

  test("starts sandboxed, and full access is the user's choice", async () => {
    expect((await mac.host.call("server.info", {})).fullAccess).toBe(false);
    // Turning it on is critical (the passcode), turning it off isn't: the call is accepted.
    expect((await mac.host.call("settings.setFullAccess", { enabled: false })).info.fullAccess).toBe(false);
  });

  test("uses Chrome by default, never the downloaded Chromium", async () => {
    expect((await mac.host.call("server.info", {})).browser?.engine).not.toBe("chromium");
  });

  test("has the Apple apps, and can move itself to another machine", async () => {
    expect((await reminders(mac)).available).toBe(true);
    expect(mac.app.services.mcp.toolNames()).toEqual(expect.arrayContaining(["transfer_check_target", "transfer_start"]));
  });
});

describe("a server with no Mac", () => {
  test("says so, and its own device is the server", async () => {
    const info = await server.host.call("server.info", {});
    expect(info.headless).toBe(true);
    const host = (await server.host.call("devices.list", {})).devices.find((d) => d.isHost)!;
    expect(host).toMatchObject({ name: "This server", platform: "cli" });
  });

  test("always works with full access: neither Settings nor the agent can turn it off", async () => {
    expect((await server.host.call("server.info", {})).fullAccess).toBe(true);
    await expect(server.host.call("settings.setFullAccess", { enabled: false })).rejects.toThrow("always works with full access");
    server.fake.enqueue({ tools: [{ name: "mcp__krewbot__settings_update", input: { change: { fullAccess: false } } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await server.ask(server.mainChatId, "turn off full access"))).toContain("always works with full access");
    expect((await server.host.call("server.info", {})).fullAccess).toBe(true);
  }, 60_000);

  test("uses the downloaded Chromium by default", async () => {
    expect((await server.host.call("server.info", {})).browser?.engine).toBe("chromium");
  });

  test("has the Apple apps only while a Mac app is connected, and can't move itself yet", async () => {
    expect((await reminders(server)).available).toBe(false);
    expect(server.app.services.mcp.toolNames().filter((n) => n.startsWith("transfer_"))).toEqual([]);
  });
});
