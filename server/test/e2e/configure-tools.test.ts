// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the assistant's other KrewBot tools (secrets, setup offers, status, devices). The others:
// configure-passcode, configure-settings, configure-manual.
import { describe, expect, test } from "bun:test";
import { logger } from "../../src/core/log.ts";
import { agentCalls, cardOf, lastCard, mainMessages, phone, t, useConfigureServer } from "../support/configure-fixture.ts";

useConfigureServer();

describe("the assistant configures KrewBot", () => {
  test("secrets go through a card straight to the server; a model token doesn't need the passcode", async () => {
    expect(await agentCalls("request_secret", { kind: "tavily-key", reason: "For web search" })).toContain("card for the tavily-key");
    const tavily = await lastCard("secret_request");
    expect(cardOf(tavily).secret).toMatchObject({ kind: "tavily-key", critical: false });
    await phone.call("secrets.submit", { messageId: tavily.id, value: "tvly-0123456789abcdef" });
    // The agent is told it's saved, and carries on.
    await t.app.services.turns.idle(t.mainChatId); // the note to the agent was queued before the call returned
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("The user entered the Tavily key; it's saved.");
    expect((await t.host.call("server.info", {})).webSearch.tavilyKey).toBe(true);
    expect(cardOf((await mainMessages()).find((m) => m.id === tavily.id)!).done).toBe(true);
    await expect(phone.call("secrets.submit", { messageId: tavily.id, value: "x" })).rejects.toThrow("already done");
    // The agent never saw the key: not in any request it was sent.
    expect(JSON.stringify(t.fake.mainRequests)).not.toContain("tvly-0123456789abcdef");

    await agentCalls("request_secret", {
      kind: "model-token",
      reason: "A new Anthropic key",
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    const model = await lastCard("secret_request");
    expect(cardOf(model).secret).toMatchObject({ critical: false, provider: "anthropic" });
    await phone.call("secrets.submit", { messageId: model.id, value: "sk-ant-api03-abcdefghij" });
    await t.app.services.turns.idle(t.mainChatId); // the note to the agent was queued before the call returned
    expect((await t.host.call("server.info", {})).model).toMatchObject({
      provider: "anthropic",
      model: "claude-opus-5-5",
      // Already used: the agent's reply to "it's saved" ran on the new token.
      status: "ok",
    });
    // Back to the test's model.
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: (await import("../support/harness.ts")).REAL_TOKEN });
  }, 120_000);

  test("offer_setup covers every kind and skips what's done", async () => {
    expect(
      await agentCalls("offer_setup", { what: "connection", connections: ["imap"], provider: "icloud", reason: "Your iCloud mail" }),
    ).toContain("connect iCloud Mail");
    expect(cardOf(await lastCard("setup")).setup).toEqual({
      what: "connection",
      connections: ["imap"],
      provider: "icloud",
      reason: "Your iCloud mail",
    });
    // Outlook (like Gmail) is an app through Composio now, not a built-in connection (R4).
    expect(await agentCalls("offer_setup", { what: "connection", connections: ["outlook"], reason: "Your Outlook mail" })).toMatch(
      /invalid|expected/i,
    );
    // The kinds before `connection` aren't offered any more.
    expect(await agentCalls("offer_setup", { what: "microsoft", reason: "Your Outlook mail" })).toMatch(/invalid|expected/i);
    expect(await agentCalls("offer_setup", { what: "passcode", reason: "xyz" })).toContain("Already done");
    expect(await agentCalls("offer_setup", { what: "iphone", reason: "xyz" })).toContain("Already done");
  }, 90_000);

  test("krewbot_status shows the state and recent errors, with secrets removed", async () => {
    logger("test").error("upstream refused", { header: "Bearer sk-ant-api03-SECRETSECRETSECRET" });
    const text = await agentCalls("krewbot_status", {});
    expect(text).toContain("Passcode: set");
    expect(text).toContain("Test iPhone");
    expect(text).toContain("settings.json: valid");
    expect(text).toContain("upstream refused");
    expect(text).not.toContain("SECRETSECRET");
  }, 60_000);

  test("removing a device is critical and asks; restart isn't available without a supervisor", async () => {
    const iphone = (await t.host.call("devices.list", {})).devices.find((d) => d.name === "Test iPhone")!;
    expect(await agentCalls("remove_device", { id: iphone.id })).toContain("queued as #");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "remove_device")).toMatchObject({
      critical: true,
      action: "Remove the device “Test iPhone” (iphone)",
    });
    expect(await agentCalls("restart_server", { reason: "new ports" })).toContain("can't restart itself");
  }, 90_000);
});
