// The skills folder is the agent's: a name already taken by a link (even one that leads nowhere) is taken, so a
// downloaded skill is never written through it.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsFile } from "../../src/settings/settings-file.ts";
import { Skills } from "../../src/skills/skills.ts";

const dir = mkdtempSync(join(tmpdir(), "skills-install-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a name taken by a link that leads nowhere is taken: nothing is written where it points", () => {
  const settings = { value: {}, onChange() {}, update() {} } as unknown as SettingsFile;
  const skills = new Skills(settings, join(dir, "skills"), join(dir, "exposed"));
  mkdirSync(join(dir, "home"));
  symlinkSync(join(dir, "home/new"), join(dir, "skills/taken"));
  const md = new TextEncoder().encode("---\nname: taken\ndescription: d\n---\n");
  const files = [
    { path: "scripts/run.sh", data: new TextEncoder().encode("echo\n") },
    { path: "SKILL.md", data: md },
  ];
  expect(() => skills.install({ url: "https://example.com/taken", files, hash: "" })).toThrow(/already exists/);
  expect(existsSync(join(dir, "home/new"))).toBe(false);
  // Nor is it a skill to turn off or remove.
  expect(() => skills.setEnabled("taken", false)).toThrow();
});
