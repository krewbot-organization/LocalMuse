// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the manual. The others: configure-passcode, configure-settings, configure-tools.
import { describe, expect, test } from "bun:test";
import { COMMANDS } from "../../src/cli/help.ts";
import { describeSettings } from "../../src/mcp/tools/configure.ts";
import { MANUAL_NAMES, manualPage } from "../../src/mcp/tools/manual.ts";
import { ASK_FIRST_SETTINGS, REFUSED_SETTINGS } from "../../src/security/critical.ts";
import { SettingsSchema } from "../../src/settings/settings-file.ts";
import { agentCalls, t, useConfigureServer } from "../support/configure-fixture.ts";

useConfigureServer();

describe("the manual", () => {
  test("every page reads, and manual_read's description lists each one", async () => {
    expect(MANUAL_NAMES).toEqual(["features", "security", "access", "devices", "moving", "troubleshooting", "cli"]);
    for (const page of MANUAL_NAMES) expect((await agentCalls("manual_read", { page })).length).toBeGreaterThan(200);
    const description = t.app.services.mcp.describeTools().find((d) => d.name === "manual_read")!.description;
    for (const page of MANUAL_NAMES) expect(description).toContain(`\n- ${page}: `);
  }, 90_000);

  test("the generated pages come from the code: the CLI's help, the Ask-only and refused lists", () => {
    const cli = manualPage("cli")!;
    for (const [name, h] of Object.entries(COMMANDS)) {
      expect(cli).toContain(`krewbot ${name}: ${h.summary}`);
      for (const line of h.usage) expect(cli).toContain(line);
    }
    const security = manualPage("security")!;
    for (const what of [...ASK_FIRST_SETTINGS, ...REFUSED_SETTINGS]) expect(security).toContain(what);
  });

  test("settings_update names every refused and every asks-first change", () => {
    const description = t.app.services.mcp.describeTools().find((d) => d.name === "settings_update")!.description;
    for (const what of [...ASK_FIRST_SETTINGS, ...REFUSED_SETTINGS]) expect(description).toContain(what);
  });

  test("every settings key is described, with its range, records walked", () => {
    const text = describeSettings();
    const keys: string[] = [];
    const walk = (schema: { properties?: Record<string, object>; patternProperties?: Record<string, object> }, path: string) => {
      const record = schema.patternProperties ? Object.values(schema.patternProperties)[0] : undefined;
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
    expect(text).toContain("- model.keepOpenMinutes (integer 0–60): ");
    expect(text).toContain('- friends.sharing.<key>.calendar ("off" | "free-busy" | "details"): ');
  });
});
