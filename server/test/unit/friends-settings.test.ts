// settings_update on friends.sharing (friends.md): a change to one friend merges into that friend's entry and
// leaves the other friends alone; widening is a loosening change named by the friend's label.
import { expect, test } from "bun:test";
import { merge } from "../../src/settings/agent-settings.ts";
import { looseningChanges } from "../../src/security/critical.ts";
import type { SettingsData } from "../../src/settings/settings-file.ts";

const current = {
  friends: {
    maxTurns: 20,
    sharing: {
      a: { label: "Marco", calendar: "free-busy", wikiPages: ["food.md"] },
      b: { label: "Ada", calendar: "details" },
    },
  },
} as unknown as SettingsData;

test("a partial update to one friend keeps the other friends and that friend's label", () => {
  const next = merge(current, { friends: { sharing: { a: { calendar: "details" } } } } as never);
  expect(next.friends?.sharing?.a).toEqual({ label: "Marco", calendar: "details", wikiPages: ["food.md"] } as never);
  expect(next.friends?.sharing?.b).toEqual({ label: "Ada", calendar: "details" } as never);
  expect(next.friends?.maxTurns).toBe(20);
});

test("null removes one friend's entry or one key of it", () => {
  const next = merge(current, { friends: { sharing: { b: null, a: { wikiPages: null } } } } as never);
  expect(next.friends?.sharing?.b).toBeUndefined();
  expect(next.friends?.sharing?.a).toEqual({ label: "Marco", calendar: "free-busy" } as never);
});

test("widening one friend is a loosening change, named by its label; narrowing isn't", () => {
  const wider = merge(current, { friends: { sharing: { a: { calendar: "details" } } } } as never);
  expect(looseningChanges(current, wider)).toEqual(["Marco is now shared calendar (details)"]);
  const narrower = merge(current, { friends: { sharing: { b: { calendar: "off" } } } } as never);
  expect(looseningChanges(current, narrower)).toEqual([]);
});
