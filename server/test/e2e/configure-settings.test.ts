// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the assistant reads and changes the settings. The others: configure-passcode, configure-tools,
// configure-manual.
import { describe, expect, test } from "bun:test";
import { agentCalls, cardOf, lastCard, lastResult, phone, t, tool, useConfigureServer } from "../support/configure-fixture.ts";
import { textOf } from "../support/harness.ts";

useConfigureServer();

describe("the assistant configures KrewBot", () => {
  test("settings_get shows the settings with defaults and what each key does", async () => {
    const text = await agentCalls("settings_get", {});
    expect(text).toContain('"startHour": 7');
    expect(text).toContain("- checkIn.startHour (integer 0–23): ");
    // What isn't the assistant's to change is named, not described.
    expect(text).toContain("- network, tailscale, relay, cloud, pairing, gateway, account,");
    // Asked what's set to Always, the assistant looks here: it's told where the user sees them (F9).
    expect(text).toContain("Settings → Privacy & Security");
  }, 60_000);

  test("settings_get shows every section: sharing turned on in the app reads as on (B5)", async () => {
    await t.host.call("settings.setShareConversations", { enabled: true });
    try {
      const text = await agentCalls("settings_get", {});
      expect(text).toContain('"shareConversations": true');
      expect(text).toContain('"bugReports": true');
      // Sections that were left out before, with their defaults.
      expect(text).toContain('"tailscale": {');
      expect(text).toContain('"connections": {');
    } finally {
      await t.host.call("settings.setShareConversations", { enabled: false });
    }
  }, 60_000);

  test("an ordinary change applies at once with an Undo card; Undo puts it back", async () => {
    // Name D18: the assistant already has its generated name (Grace isn't on the list).
    const generated = (await t.host.call("server.info", {})).assistantName;
    expect(await agentCalls("settings_update", { change: { checkIn: { startHour: 9 }, assistantName: "Grace" } })).toContain(
      `assistantName: "${generated}" → "Grace"`,
    );
    expect((await t.host.call("server.info", {})).checkIn.startHour).toBe(9);
    const card = await lastCard("settings_changed");
    expect(cardOf(card).settings).toMatchObject({
      undoable: true,
      changes: expect.arrayContaining([{ key: "checkIn.startHour", from: null, to: 9 }]),
    });
    await phone.call("settings.undo", { messageId: card.id });
    const info = await t.host.call("server.info", {});
    expect(info.checkIn.startHour).toBe(7);
    expect(info.assistantName).toBe(generated);
    await expect(phone.call("settings.undo", { messageId: card.id })).rejects.toThrow("already undone");
    // A change that doesn't fit the schema is refused with the reason.
    expect(await agentCalls("settings_update", { change: { checkIn: { everyHours: 99 } } })).toContain("Not changed: /checkIn/everyHours");
    // Keeping the Mac awake is ordinary too (decisions of 2026-11-15, Q5).
    expect(await agentCalls("settings_update", { change: { power: { keepAwake: true } } })).toContain("Changed: power.keepAwake");
    expect((await lastCard("settings_changed")).parts.some((p) => p.type === "card" && p.settings?.undoable)).toBe(true);
  }, 90_000);

  test("where KrewBot connects is the user's alone: refused with no card (decisions of 2026-11-15, Q5)", async () => {
    const before = (await t.host.call("approvals.list", { status: "pending" })).approvals.length;
    expect(await agentCalls("settings_update", { change: { relay: { url: "wss://elsewhere.example" } } })).toContain(
      "Refused: only the user",
    );
    expect(await agentCalls("settings_update", { change: { telemetry: { url: "https://elsewhere.example" } } })).toContain("Refused");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals.length).toBe(before);
  }, 90_000);

  test("a critical change waits for an Ask-only approval (one tap, no Always), then applies without Undo", async () => {
    // Turned off on purpose earlier (the passcode tests did that when this was one file): the change shows "false".
    await t.host.call("settings.setFullAccess", { enabled: false });
    expect(await agentCalls("settings_update", { change: { fullAccess: true } })).toContain("queued as #");
    expect((await t.host.call("server.info", {})).fullAccess).toBe(false);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "settings_update")!;
    expect(pending).toMatchObject({ critical: true, kind: "full-access", action: "Change settings: fullAccess: false → true" });
    expect(pending.offersAlways).toBeUndefined();
    await expect(phone.call("approvals.decide", { id: pending.id, decision: "approve", always: true })).rejects.toThrow("allowed always");

    t.fake.enqueue({ tools: [tool("settings_update", { change: { fullAccess: true } })] }, (req) => ({ text: lastResult(req) }));
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Changed: fullAccess"),
      60_000,
    );
    await phone.call("approvals.decide", { id: pending.id, decision: "approve" });
    await done;
    await t.app.services.turns.idle(t.mainChatId);
    expect((await t.host.call("server.info", {})).fullAccess).toBe(true);
    const card = await lastCard("settings_changed");
    expect(cardOf(card).settings!.undoable).toBe(false);
    await expect(phone.call("settings.undo", { messageId: card.id })).rejects.toThrow("can't be undone");
    await t.host.call("settings.setFullAccess", { enabled: false });
  }, 120_000);
});
