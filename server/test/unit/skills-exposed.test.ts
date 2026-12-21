// The folder of enabled skills the engines read: brought up to date before every turn, untouched when nothing changed
// (OpenCode reading it midway told the model a skill had gone and come back).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_SKILLS, Skills } from "../../src/skills/skills.ts";
import type { SettingsFile } from "../../src/settings/settings-file.ts";

let root: string;
let skills: Skills;
let value: { skills?: { disabled?: string[] }; alpha?: Record<string, boolean> };
const mine = (name: string, text = "Do it.") => {
  mkdirSync(join(root, "skills", name), { recursive: true });
  writeFileSync(join(root, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n\n${text}\n`);
};
const exposed = (...path: string[]) => join(root, "exposed", ...path);
const names = () => readdirSync(exposed("skills")).sort();
const builtins = Object.keys(BUILTIN_SKILLS);
/** Every entry and when it was made: a file or folder made again has another inode or change time. */
const state = () =>
  (readdirSync(root + "/exposed", { recursive: true }) as string[])
    .sort()
    .map((p) => [p, lstatSync(exposed(p), { bigint: true })] as const)
    .map(([p, s]) => `${p} ${s.ino} ${s.ctimeNs}`);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "krewbot-skills-"));
  value = {};
  const settings = {
    get value() {
      return value;
    },
    onChange: () => () => {},
  } as unknown as SettingsFile;
  skills = new Skills(settings, join(root, "skills"), exposed());
  mine("invoices");
  skills.sync();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("nothing changed: nothing in the folder is made again", () => {
  const before = state();
  expect(before.length).toBeGreaterThan(5);
  skills.sync();
  expect(state()).toEqual(before);
});

test("a skill added, edited, turned off or removed is what the next turn reads; the others stay as they are", () => {
  const setup = lstatSync(exposed("skills", "krewbot-setup", "SKILL.md")).ino;
  mine("recipes");
  mine("invoices", "Do it twice.");
  skills.sync();
  expect(names()).toEqual([...builtins, "invoices", "recipes"].sort());
  expect(readFileSync(exposed("skills", "invoices", "SKILL.md"), "utf8")).toContain("Do it twice.");
  value = { skills: { disabled: ["invoices"] } };
  skills.sync();
  expect(names()).toEqual([...builtins, "recipes"].sort());
  rmSync(join(root, "skills", "recipes"), { recursive: true });
  skills.sync();
  expect(names()).toEqual([...builtins].sort());
  expect(lstatSync(exposed("skills", "krewbot-setup", "SKILL.md")).ino).toBe(setup);
});

test("an update's built-in text replaces the old one, and an alpha skill comes and goes with its feature", () => {
  writeFileSync(exposed("skills", "krewbot-setup", "SKILL.md"), "the text of an older version");
  value = { alpha: { voiceCalls: true } };
  skills.sync();
  expect(readFileSync(exposed("skills", "krewbot-setup", "SKILL.md"), "utf8")).toBe(BUILTIN_SKILLS["krewbot-setup"]!);
  expect(names()).toContain("voice-call");
  value = {};
  skills.sync();
  expect(names()).not.toContain("voice-call");
});

test("anything else put in the folder is cleared: the engine would load it as part of the plugin", () => {
  mkdirSync(exposed("hooks"));
  writeFileSync(exposed("hooks", "hooks.json"), "{}");
  writeFileSync(exposed(".claude-plugin", "extra.json"), "{}");
  writeFileSync(exposed("skills", "krewbot-setup", "extra.sh"), "true");
  rmSync(exposed("skills", "invoices"));
  symlinkSync(tmpdir(), exposed("skills", "invoices"));
  skills.sync();
  expect(readdirSync(exposed()).sort()).toEqual([".claude-plugin", "skills"]);
  expect(readdirSync(exposed(".claude-plugin"))).toEqual(["plugin.json"]);
  expect(readdirSync(exposed("skills", "krewbot-setup"))).toEqual(["SKILL.md"]);
  expect(readFileSync(exposed("skills", "invoices", "SKILL.md"), "utf8")).toContain("Do it.");

  // The skills folder itself swapped for a link: made again, and nothing written or removed where it led.
  const other = join(root, "other");
  mkdirSync(join(other, "keep"), { recursive: true });
  rmSync(exposed("skills"), { recursive: true });
  symlinkSync(other, exposed("skills"));
  skills.sync();
  expect(lstatSync(exposed("skills")).isDirectory()).toBe(true);
  expect(existsSync(join(other, "keep"))).toBe(true);
  expect(readdirSync(other)).toEqual(["keep"]);
});

test("a folder planted under a name every object has is cleared too", () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    mkdirSync(exposed("skills", name));
    writeFileSync(exposed("skills", name, "SKILL.md"), "planted");
  }
  skills.sync();
  expect(names()).toEqual([...builtins, "invoices"].sort());
});

test("a folder that can't be read or written as it is gets made again, instead of failing every turn", () => {
  // Root reads and writes everything, so there it's run as another user (once the code is loaded).
  const file = JSON.stringify(join(import.meta.dir, "../../src/skills/skills.ts"));
  const run = (body: string) =>
    Bun.spawnSync([process.execPath, "-e", body], { stderr: "pipe", env: { ...process.env, KREWBOT_LOG: "warn" } });
  const r = run(`
    const { mkdtempSync, chmodSync, rmSync, mkdirSync, readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { Skills } = await import(${file});
    if (process.getuid() === 0) {
      process.setgid(65534);
      process.setuid(65534);
    }
    const root = mkdtempSync(join(tmpdir(), "krewbot-skills-other-"));
    const s = new Skills({ value: {}, onChange() {} }, join(root, "skills"), join(root, "exposed"));
    s.sync();
    const setup = join(root, "exposed/skills/krewbot-setup/SKILL.md");
    chmodSync(setup, 0);
    s.sync();
    if (!readFileSync(setup, "utf8").includes("setup")) throw new Error("not made again");
    rmSync(join(root, "exposed/skills"), { recursive: true });
    mkdirSync(join(root, "exposed/skills"), { mode: 0o555 });
    s.sync();
    if (!readdirSync(join(root, "exposed/skills")).includes("shopping")) throw new Error("not written again");
    rmSync(root, { recursive: true });
  `);
  // Each time it says so in the log, once.
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  expect(r.stderr.toString().match(/made again/g)).toHaveLength(2);
});
