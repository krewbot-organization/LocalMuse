import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemInstructions } from "../../src/memory/instructions.ts";
import { Wiki } from "../../src/memory/wiki.ts";
import type { Platform } from "../../src/protocol/models.ts";
import { BUILTIN_SKILLS } from "../../src/skills/skills.ts";

// The guided setup follows where the assistant runs and the device the user is on (2026-11-23: a hosted
// assistant, talking to the user's only device, an iPhone, offered "KrewBot on your iPhone" because "right now
// you're talking to me from your Mac … I'll still be running here at home").

const dir = mkdtempSync(join(tmpdir(), "lm-setup-steps-"));
const build = (runsOn: "mac" | "hosted" | "server", paired: Platform[], writingFrom?: Platform) =>
  buildSystemInstructions({
    assistantName: "Muse",
    wiki: new Wiki(dir),
    memoryDir: dir,
    workspaceDir: dir,
    skillsDir: dir,
    sandboxed: true,
    runsOn,
    paired,
    ...(writingFrom ? { writingFrom } : {}),
  });
const steps = (prompt: string) => prompt.slice(prompt.indexOf("## Setup steps"), prompt.indexOf("## Connectors"));
const IPHONE_STEP = "`offer_setup` with `iphone`";

test("hosted, on its only device, an iPhone: no iPhone step, no Mac, no home, no Messages or Tailscale", () => {
  const p = build("hosted", ["iphone"], "iphone");
  const s = steps(p);
  expect(s).toContain("**Mail and calendar.**");
  expect(s).toContain("**Web search.**");
  expect(s).not.toContain(IPHONE_STEP);
  expect(s).not.toContain("mac_request_access");
  expect(s).not.toContain("tailscale");
  expect(s).toContain("never say you run at home or on their Mac");
  expect(p).toContain("they talk to you from their iPhone (right now from their iPhone).");
  expect(p).not.toContain("from their Mac");
  expect(p).toContain("No Mac is paired with you, so you have no mac_* tools");
});

test("hosted, before the first message, with only an iPhone paired: still the iPhone they're on", () => {
  const s = steps(build("hosted", ["iphone"]));
  expect(s).not.toContain(IPHONE_STEP);
  expect(s).toContain("They're on their iPhone.");
});

test("hosted, on a paired Mac with no iPhone: the iPhone step (Add device on that Mac), but no Messages or Tailscale", () => {
  const p = build("hosted", ["mac"], "mac");
  const s = steps(p);
  expect(s).toContain(IPHONE_STEP);
  expect(s).not.toContain("mac_request_access");
  expect(s).not.toContain("tailscale");
  expect(s).toContain("never say you run at home or on their Mac");
  expect(p).not.toContain("No Mac is paired");
});

test("hosted, on a Mac with an iPhone paired too: no iPhone step", () => {
  const p = build("hosted", ["mac", "iphone"], "mac");
  expect(steps(p)).not.toContain(IPHONE_STEP);
  expect(p).toContain("they talk to you from their Mac and iPhone (right now from their Mac).");
});

test("self-hosted Mac without an iPhone: every step, iPhone included", () => {
  const s = steps(build("mac", ["mac"], "mac"));
  expect(s).toContain(IPHONE_STEP);
  expect(s).toContain("mac_request_access");
  expect(s).toContain("`offer_setup` with `tailscale`");
  expect(s).not.toContain("KrewBot cloud");
});

test("self-hosted Mac with an iPhone paired: no iPhone step, the rest stays", () => {
  const s = steps(build("mac", ["mac", "iphone"], "mac"));
  expect(s).not.toContain(IPHONE_STEP);
  expect(s).toContain("mac_request_access");
  expect(s).toContain("`offer_setup` with `tailscale`");
});

test("self-hosted Mac, the user writing from an iPhone: no iPhone step", () => {
  const p = build("mac", ["mac", "iphone"], "iphone");
  expect(steps(p)).not.toContain(IPHONE_STEP);
  expect(p).toContain("(right now from their iPhone)");
});

test("the setup skill takes its steps from the instructions, not a fixed list that offers the iPhone to everyone", () => {
  const skill = BUILTIN_SKILLS["krewbot-setup"]!;
  expect(skill).toContain('under "Setup steps"');
  expect(skill).not.toContain("on your iPhone too");
});
