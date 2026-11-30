// B5 (beta feedback, 2026-11-25): settings_get built its view from a fixed list of sections, so the assistant
// never saw telemetry (and eight others) and said sharing was off while it was on. Every section of the schema
// now shows: this fails if one is ever left out again.
import { describe, expect, test } from "bun:test";
import { withDefaults } from "../../src/settings/agent-settings.ts";
import { DEFAULT_TELEMETRY_URL, SettingsSchema, type SettingsData } from "../../src/settings/settings-file.ts";

describe("settings_get's view of settings.json", () => {
  test("no section of the schema is left out", () => {
    for (const key of Object.keys(SettingsSchema.properties)) {
      const marker = { __kept: key };
      const shown = withDefaults({ [key]: marker } as unknown as SettingsData) as Record<string, unknown>;
      expect(key in shown, `${key} is missing from settings_get`).toBe(true);
    }
  });

  test("telemetry shows what the app set, with its defaults", () => {
    expect(withDefaults({}).telemetry).toEqual({ shareConversations: false, bugReports: true, url: DEFAULT_TELEMETRY_URL });
    expect(withDefaults({ telemetry: { shareConversations: true } }).telemetry?.shareConversations).toBe(true);
    expect(withDefaults({ telemetry: { url: "" } }).telemetry?.url).toBe("");
  });

  test("a section the file has is kept as it is", () => {
    const d = { timeZone: "Europe/Rome", browser: { engine: "chrome" } } as SettingsData;
    expect(withDefaults(d)).toMatchObject({ timeZone: "Europe/Rome", browser: { engine: "chrome" } });
  });
});
