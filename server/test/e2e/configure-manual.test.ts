// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the manual. The others: configure-passcode, configure-settings, configure-tools.
import { describe, expect, test } from "bun:test";
import { MANUAL_PAGES } from "../../src/mcp/tools/manual.ts";
import { SettingsSchema } from "../../src/settings/settings-file.ts";
import { agentCalls, t, useConfigureServer } from "../support/configure-fixture.ts";

useConfigureServer();

describe("the manual", () => {
  test("every page reads, and the generated pages come from the running server", async () => {
    expect(await agentCalls("manual_read", { page: "index" })).toContain("The KrewBot manual");
    const tools = await agentCalls("manual_read", { page: "tools" });
    expect(tools).toContain("## settings_update");
    expect(await agentCalls("manual_read", { page: "settings-reference" })).toContain("appLock.afterMinutes");
  }, 90_000);

  test("the manual covers every tool and every settings key", () => {
    const prose = Object.values(MANUAL_PAGES).join("\n");
    const missingTools = t.app.services.mcp.toolNames().filter((n) => !prose.includes(n));
    expect(missingTools).toEqual([]);
    const keys: string[] = [];
    const walk = (schema: { properties?: Record<string, { properties?: object }> }, path: string) => {
      for (const [k, v] of Object.entries(schema.properties ?? {})) {
        if (k === "$schema") continue;
        if (v.properties) walk(v as never, path ? `${path}.${k}` : k);
        else keys.push(path ? `${path}.${k}` : k);
      }
    };
    walk(SettingsSchema as never, "");
    expect(keys.filter((k) => !MANUAL_PAGES.settings.includes(k))).toEqual([]);
  });
});
