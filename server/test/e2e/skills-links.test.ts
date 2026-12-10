// Skills are read from a folder the agent writes. A SKILL.md is read only as a regular file (not a FIFO, socket or
// device), and a link is followed only to the skills folder, the user folder or (on a Mac) the home folder, judged
// hop by hop before anything is opened there. Anything else is skipped and logged; the rest keep working.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
const outside = mkdtempSync(join(tmpdir(), "krewbot-outside-"));
beforeAll(async () => {
  t = await startTestServer({});
}, 30_000);
afterAll(async () => {
  await t?.stop();
  rmSync(outside, { recursive: true, force: true });
}, 30_000);

const md = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill\n---\n\nBody of ${name}.\n`;
const skill = (name: string) => join(t.dirs.userDir, "skills", name);

test("a SKILL.md that isn't a regular file is skipped; links go only to allowed folders", async () => {
  mkdirSync(skill("plain"), { recursive: true });
  writeFileSync(join(skill("plain"), "SKILL.md"), md("plain"));
  // A FIFO: skipped, never opened.
  mkdirSync(skill("fifo"), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", join(skill("fifo"), "SKILL.md")]).exitCode).toBe(0);
  // A skill folder linked from elsewhere in the home folder (a code checkout): kept on a Mac.
  mkdirSync(join(t.home, "code/linked"), { recursive: true });
  writeFileSync(join(t.home, "code/linked/SKILL.md"), md("linked"));
  symlinkSync(join(t.home, "code/linked"), skill("linked"));
  // A SKILL.md linked to another skill's, through a relative link: inside the skills folder, kept.
  mkdirSync(skill("relative"), { recursive: true });
  symlinkSync("../plain/SKILL.md", join(skill("relative"), "SKILL.md"));
  // Outside the home folder: skipped.
  mkdirSync(join(outside, "far"), { recursive: true });
  writeFileSync(join(outside, "far/SKILL.md"), md("far"));
  symlinkSync(join(outside, "far"), skill("far"));
  // A link that leaves through `..` after a link in the home folder: judged where it really goes, skipped.
  symlinkSync(outside, join(t.home, "code/out"));
  mkdirSync(skill("sneaky"), { recursive: true });
  symlinkSync(join(t.home, "code/out/far/SKILL.md"), join(skill("sneaky"), "SKILL.md"));

  // The event loop keeps running: a timer fires while the list is read.
  let ticked = false;
  setTimeout(() => (ticked = true), 50);
  const listed = await Promise.race([t.host.call("skills.list", {}), Bun.sleep(10_000).then(() => undefined)]);
  expect(listed).toBeDefined();
  await Bun.sleep(100);
  expect(ticked).toBe(true);
  expect(listed!.skills.map((s) => s.name).sort()).toEqual(["linked", "plain", "relative"]);

  // A turn still runs, with the readable skills offered to the engine (one linked into the home folder too, where
  // the engine's sandbox lets it read: not on a sandboxed Mac).
  const reply = await t.ask(t.mainChatId, "hello");
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBeTruthy();
  const sent = JSON.stringify(t.fake.mainRequests.at(-1)?.body);
  expect(sent).toContain("The plain skill");
  if (process.platform !== "darwin") expect(sent).toContain("The linked skill");
  expect(sent).not.toContain("The far skill");
}, 60_000);

test("on a hosted machine a link into the home folder is skipped", async () => {
  const h = await startTestServer({ onMac: false });
  try {
    const dir = join(h.dirs.userDir, "skills");
    mkdirSync(join(dir, "own"), { recursive: true });
    writeFileSync(join(dir, "own/SKILL.md"), md("own"));
    mkdirSync(join(h.home, "code/linked"), { recursive: true });
    writeFileSync(join(h.home, "code/linked/SKILL.md"), md("linked"));
    symlinkSync(join(h.home, "code/linked"), join(dir, "linked"));
    expect((await h.host.call("skills.list", {})).skills.map((s) => s.name)).toEqual(["own"]);
  } finally {
    await h.stop();
  }
}, 60_000);
