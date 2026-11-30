import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemInstructions } from "../../src/memory/instructions.ts";
import { Wiki } from "../../src/memory/wiki.ts";

test("the instructions say where the assistant runs: the Mac, a hosted machine or the user's server", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-instructions-"));
  const build = (runsOn: "mac" | "hosted" | "server") =>
    buildSystemInstructions({
      assistantName: "Muse",
      wiki: new Wiki(dir),
      memoryDir: dir,
      workspaceDir: dir,
      skillsDir: dir,
      sandboxed: true,
      runsOn,
    });
  expect(build("mac")).toContain("You run on the user's own Mac");
  expect(build("hosted")).toContain("You run on a private machine KrewBot hosts for the user");
  expect(build("hosted")).not.toContain("own Mac");
  expect(build("server")).toContain("You run on the user's own server");
});

test("both browser paths say identifying numbers go through the vault, never the chat (D31, 2026-11-19)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-instructions-"));
  for (const harness of [false, true]) {
    const text = buildSystemInstructions({
      assistantName: "Muse",
      wiki: new Wiki(dir),
      memoryDir: dir,
      workspaceDir: dir,
      skillsDir: dir,
      sandboxed: true,
      runsOn: "mac",
      harness,
    });
    expect(text).toContain("(passport, ID card, Known Traveler, loyalty numbers) never go in the chat");
    expect(text).toContain("{{vault:name}} into the field and KrewBot types the value");
  }
});

test("the agent uses only KrewBot's browser for websites, never one of its own (seen 2026-11-25: a Resy script's own Chromium timed out)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-instructions-"));
  const text = buildSystemInstructions({
    assistantName: "Muse",
    wiki: new Wiki(dir),
    memoryDir: dir,
    workspaceDir: dir,
    skillsDir: dir,
    sandboxed: false,
    runsOn: "hosted",
    harness: false,
  });
  expect(text).toContain("Use only these tools for websites");
  expect(text).toContain("never start a browser of your own (Playwright, Puppeteer");
});
