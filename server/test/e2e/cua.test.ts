import { existsSync } from "node:fs";
import { expect, test } from "bun:test";
import { registerDesktop } from "../support/fake-cua.ts";
import { until } from "../support/wait.ts";
import { manualPage } from "../../src/mcp/tools/manual.ts";
import { startTestServer, textOf } from "../support/harness.ts";

test("Computer use starts only with consent, discovers native MCP tools and revokes them live", async () => {
  const t = await startTestServer();
  try {
    const calls = await registerDesktop(t.host);
    const title = () => t.app.services.mcp.title("cua_run_steps");
    const toggle = (enabled: boolean) => t.host.call("settings.setAlpha", { id: "cua", enabled });
    const wait = async () => {
      await until("native Cua tool", title);
      expect(title()).toBe("Cua Driver: run_steps");
    };
    expect(title()).toBeUndefined();
    expect(manualPage("features")).not.toContain("alpha.cua");
    expect(manualPage("features", (id) => id === "cua")).toContain("alpha.cua");
    t.fake.enqueue(
      (req) => {
        expect(JSON.stringify(req.body)).not.toContain("Cua Driver");
        return { tools: [{ name: "mcp__krewbot__settings_update", input: { change: { alpha: { cua: true } } } }] };
      },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    expect(textOf(await t.ask(t.mainChatId, "enable desktop control"))).toContain("queued as #");
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "settings_update")!;
    expect(pending.action).toContain("without per-action approvals");
    expect(pending.critical).toBe(true);
    expect(pending.offersAlways).toBeUndefined();
    await t.host.call("approvals.decide", { id: pending.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(calls).toEqual([]);
    await toggle(true);
    await wait();
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__find_tools", input: { query: "cua run steps" } }] },
      (req) => {
        expect(req.toolResults.at(-1)!.text).toContain("Run native steps");
        return { tools: [{ name: "mcp__krewbot__run_tool", input: { name: "cua_run_steps", input: { steps: ["inspect", "click"] } } }] };
      },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    const result = textOf(await t.ask(t.mainChatId, "use the desktop"));
    expect(result).toContain("Native result");
    expect(result).toContain('"name":"run_steps"');
    expect(result).toContain('["inspect","click"]');
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__find_tools", input: { query: "cua_click" } }] },
      (req) => {
        const found = req.toolResults.at(-1)!.text;
        expect(found).toContain("Window click");
        expect(found).not.toContain("Browser click");
        expect(found).not.toContain('"session"');
        return {
          tools: [{ name: "mcp__krewbot__run_tool", input: { name: "krewbot_cua_click", input: { session: "invented", x: 7, y: 9 } } }],
        };
      },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    const clicked = textOf(await t.ask(t.mainChatId, "click the dot"));
    expect(clicked).toContain('"name":"click"');
    expect(clicked).not.toContain("invented");
    await toggle(false);
    expect(title()).toBeUndefined();
    await toggle(true);
    await wait();
  } finally {
    await t.stop();
  }
}, 120000);

test("hosted control uses a paired Mac, handles previews and revocation", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    const control = () => t.host.call("cua.control", { action: "status" });
    await expect(control()).rejects.toThrow("Alpha features");
    await t.host.call("settings.setAlpha", { id: "cua", enabled: true });
    expect((await control()).macs).toEqual([]);
    const devices = t.app.services.devices as unknown as {
      addDevice(name: string, platform: string, local: boolean): Promise<{ token: string; device: { id: string } }>;
    };
    const { device, token } = await devices.addDevice("Studio", "mac", false);
    const mac = await t.connect(t.baseUrl, token);
    await mac.call("mac.register", { tools: ["mac_contacts_search"] });
    expect((await control()).macs).toEqual([]);
    const calls = await registerDesktop(mac);
    await until("catalog", () => t.app.services.mcp.title("cua_run_steps"));
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__run_tool", input: { name: "cua_run_steps", input: { steps: ["TextEdit"] } } }] },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    expect(textOf(await t.ask(t.mainChatId, "use the paired Mac"))).toContain('["TextEdit"]');
    expect(calls).toContain("run");
    await until("release paired Mac", () => calls.includes("end"));
    expect((await control()).macs[0]).toMatchObject({ name: "Studio", app: "TextEdit", step: "Click" });
    const preview = await t.host.call("cua.control", { action: "preview", deviceId: device.id, task: "task1" });
    expect(preview.preview).toBe("YQ==");
    expect((await control()).preview).toBeUndefined();
    expect(calls.filter((op) => op === "preview")).toHaveLength(1);
    await mac.call("mac.register", { tools: [] });
    expect((await control()).macs).toEqual([]);
    expect(t.app.services.mcp.title("cua_run_steps")).toBeUndefined();
  } finally {
    await t.stop();
  }
}, 30000);

test("the model can use a desktop image during the turn without leaving it in chat or on disk", async () => {
  const t = await startTestServer();
  try {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const calls = await registerDesktop(t.host, png);
    await t.host.call("settings.setAlpha", { id: "cua", enabled: true });
    await until("catalog", () => t.app.services.mcp.title("cua_run_steps"));
    let path: string | undefined;
    let visible = false;
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__run_tool", input: { name: "cua_run_steps", input: { steps: ["inspect"] } } }] },
      (req) => {
        path = /\[Image: source: (.*?\.png)\]/.exec(req.toolResults.at(-1)?.text ?? "")?.[1];
        visible = req.hasImage || (!!path && path.startsWith(t.home + "/") && existsSync(path));
        return { text: "Inspected the fixture." };
      },
    );
    await t.ask(t.mainChatId, "Inspect the test app");
    await t.app.services.turns.idle(t.mainChatId);
    expect(visible).toBe(true);
    if (path) expect(existsSync(path)).toBe(false);
    const history = JSON.stringify(await t.host.call("messages.list", { chatId: t.mainChatId }));
    expect(history).not.toContain("mcp-krewbot-blob-");
    expect(history).not.toContain(png);
    await until("release test desktop", () => calls.includes("end"));
    await t.host.call("mac.register", { tools: [] });
  } finally {
    await t.stop();
  }
}, 120000);
