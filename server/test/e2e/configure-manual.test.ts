// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the manual. The others: configure-passcode, configure-settings, configure-tools.
import { describe, expect, test } from "bun:test";
import { COMMANDS } from "../../src/cli/help.ts";
import { configureTools, describeSettings, HANDS_OFF } from "../../src/mcp/tools/configure.ts";
import { MANUAL_NAMES, manualPage, manualTools } from "../../src/mcp/tools/manual.ts";
import { ASK_FIRST_SETTINGS, REFUSED_SETTINGS } from "../../src/security/critical.ts";
import { SettingsSchema } from "../../src/settings/settings-file.ts";
import { agentCalls, t, useConfigureServer } from "../support/configure-fixture.ts";

useConfigureServer();

describe("the manual", () => {
  test("every page reads, and manual_read's description lists each one", async () => {
    expect(MANUAL_NAMES).toEqual(["features", "security", "access", "devices", "moving", "troubleshooting", "cli"]);
    for (const page of MANUAL_NAMES) expect((await agentCalls("manual_read", { page })).length).toBeGreaterThan(200);
    const description = manualTools()[0]!.description;
    for (const page of MANUAL_NAMES) expect(description).toContain(`\n- ${page}: `);
  }, 90_000);

  test("the generated pages come from the code: the CLI's help; the settings lists are only in settings_update's description", () => {
    const cli = manualPage("cli")!;
    for (const [name, h] of Object.entries(COMMANDS)) {
      expect(cli).toContain(`krewbot ${name}: ${h.summary}`);
      for (const line of h.usage) expect(cli).toContain(line);
    }
    const security = manualPage("security")!;
    expect(security).toContain("settings_update's description lists the settings changes that ask first or are refused.");
    for (const what of ["model (the provider or a model)", "telemetry.bugReports turned back on"]) expect(security).not.toContain(what);
  });

  test("settings_update names every refused and every asks-first change", () => {
    const description = configureTools(t.app.services, {}).find((d) => d.name === "settings_update")!.description;
    for (const what of [...ASK_FIRST_SETTINGS, ...REFUSED_SETTINGS]) expect(description).toContain(what);
  });

  test("every changeable settings key is described, with its range, records walked; the hands-off ones in one line", () => {
    const text = describeSettings();
    const keys: string[] = [];
    const walk = (schema: { properties?: Record<string, object>; patternProperties?: Record<string, object> }, path: string) => {
      const record = schema.patternProperties ? Object.values(schema.patternProperties)[0] : undefined;
      if (HANDS_OFF.includes(path)) return;
      if (!schema.properties && !record) return void keys.push(path);
      for (const [k, v] of Object.entries(schema.properties ?? {})) if (k !== "$schema") walk(v as never, path ? `${path}.${k}` : k);
      if (record) walk(record as never, `${path}.<key>`);
    };
    walk(SettingsSchema as never, "");
    // A key is described on its own line, or by its record or object's line just above it.
    const undescribed = keys.filter((k) => {
      const parts = k.split(".");
      return !parts.some((_, i) =>
        new RegExp(
          `^- ${parts
            .slice(0, parts.length - i)
            .join("\\.")
            .replace(/[<>]/g, "\\$&")}( \\([^)]*\\))?: `,
          "m",
        ).test(text),
      );
    });
    expect(undescribed).toEqual([]);
    expect(text.split("\n")[0]).toStartWith(`- ${HANDS_OFF.join(", ")}: `);
    for (const section of ["network", "relay", "gateway", "account", "push"]) {
      expect(HANDS_OFF).toContain(section);
      expect(text).not.toContain(`- ${section}.`);
    }
    expect(text).toContain("- model.keepOpenMinutes (integer 0–60): ");
    expect(text).toContain('- friends.sharing.<key>.calendar ("off" | "free-busy" | "details"): ');
  });
});
