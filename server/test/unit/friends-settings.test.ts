// settings_update on friends.sharing (friends.md): a change to one friend merges into that friend's entry and
// leaves the other friends alone; widening is a loosening change named by the friend's label.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { merge } from "../../src/settings/agent-settings.ts";
import { looseningChanges } from "../../src/security/critical.ts";
import { SettingsFile, type SettingsData } from "../../src/settings/settings-file.ts";

const current = {
  friends: {
    maxTurns: 20,
    sharing: {
      a: { label: "Marco", calendar: "free-busy", spaces: ["trips"] },
      b: { label: "Ada", calendar: "details" },
    },
  },
} as unknown as SettingsData;

test("a partial update to one friend keeps the other friends and that friend's label", () => {
  const next = merge(current, { friends: { sharing: { a: { calendar: "details" } } } } as never);
  expect(next.friends?.sharing?.a).toEqual({ label: "Marco", calendar: "details", spaces: ["trips"] } as never);
  expect(next.friends?.sharing?.b).toEqual({ label: "Ada", calendar: "details" } as never);
  expect(next.friends?.maxTurns).toBe(20);
});

test("null removes one friend's entry or one key of it", () => {
  const next = merge(current, { friends: { sharing: { b: null, a: { spaces: null } } } } as never);
  expect(next.friends?.sharing?.b).toBeUndefined();
  expect(next.friends?.sharing?.a).toEqual({ label: "Marco", calendar: "free-busy" } as never);
});

test("widening one friend is a loosening change, named by its label; narrowing isn't", () => {
  const wider = merge(current, { friends: { sharing: { a: { calendar: "details" } } } } as never);
  expect(looseningChanges(current, wider)).toEqual(["Marco is now shared calendar (details)"]);
  const narrower = merge(current, { friends: { sharing: { b: { calendar: "off" } } } } as never);
  expect(looseningChanges(current, narrower)).toEqual([]);
});

test("wiki pages and Library items, no longer shared (2026-11-30), leave an old settings.json that still loads", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-friends-"));
  try {
    const path = join(dir, "settings.json");
    const old = {
      friends: {
        sharing: { a: { label: "Marco", calendar: "free-busy", wikiPages: ["food.md"], library: ["ws:x.pdf"], spaces: ["trips"] } },
      },
    };
    writeFileSync(path, JSON.stringify(old));
    const f = new SettingsFile(path, join(dir, "no-policy.json"));
    expect(f.value.friends?.sharing?.a).toEqual({ label: "Marco", calendar: "free-busy", spaces: ["trips"] });
    expect(JSON.parse(readFileSync(path, "utf8")).friends.sharing.a).toEqual({ label: "Marco", calendar: "free-busy", spaces: ["trips"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
