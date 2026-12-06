// use_file copies one approved file into the workspace's files/. The file checked against the forbidden list,
// shown on the card and copied is the file itself, links resolved; one put at the same path after the approval
// isn't copied; and the copy never goes through a link out of the workspace. The real server and engine; a
// scripted model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

let t: TestServer;
let outside: string;
let workspace: string;
beforeAll(async () => {
  t = await startTestServer({});
  outside = mkdtempSync(join(tmpdir(), "krewbot-use-file-"));
  workspace = join(t.dirs.userDir, "workspace");
  mkdirSync(workspace, { recursive: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  rmSync(outside, { recursive: true, force: true });
}, 30_000);

async function useFile(input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [tool("use_file", input)] }, (req) => ({ text: lastResult(req) }));
  const reply = textOf(await t.ask(t.mainChatId, "use that file"));
  await t.app.services.turns.idle(t.mainChatId);
  return reply;
}

const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.tool === "use_file");

/** Approves the last use_file card as the user would; the agent is told and calls use_file again. Its result. */
async function approveAndRetry(input: Record<string, unknown>): Promise<{ action: string; result: string }> {
  const card = (await pending()).at(-1)!;
  let result = "";
  t.fake.enqueue({ tools: [tool("use_file", input)] }, (req) => {
    result = lastResult(req);
    return { text: "ok" };
  });
  const done = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "ok",
    60_000,
  );
  await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
  await done;
  await t.app.services.turns.idle(t.mainChatId);
  return { action: card.action, result };
}

describe("use_file", () => {
  test("a link to KrewBot's own data is refused with no card", async () => {
    writeFileSync(join(t.dirs.dataDir, "host-token"), "not-a-real-token");
    symlinkSync(join(t.dirs.dataDir, "host-token"), join(workspace, "notes.txt"));
    const before = (await pending()).length;
    const reply = await useFile({ path: join(workspace, "notes.txt"), reason: "read my notes" });
    expect(reply).toContain("Refused");
    expect((await pending()).length).toBe(before);
  }, 60_000);

  test("the card shows the file itself, and another file put at that path after the approval isn't copied", async () => {
    const report = join(outside, "report.txt");
    writeFileSync(report, "the approved report");
    symlinkSync(report, join(workspace, "report-link.txt"));
    const input = { path: join(workspace, "report-link.txt"), reason: "summarise it" };
    expect(await useFile(input)).toContain("queued");
    const card = (await pending()).at(-1)!;
    expect(card.action).toContain(report);

    writeFileSync(join(outside, "other.txt"), "something else");
    renameSync(join(outside, "other.txt"), report);
    expect((await approveAndRetry(input)).result).not.toContain("Copied");
    const files = join(workspace, "files");
    expect(existsSync(files) ? readdirSync(files).map((f) => readFileSync(join(files, f), "utf8")) : []).not.toContain("something else");
  }, 60_000);

  test("an approved file is copied into files/, never through a link out of the workspace", async () => {
    const target = mkdtempSync(join(tmpdir(), "krewbot-use-file-target-"));
    try {
      rmSync(join(workspace, "files"), { recursive: true, force: true });
      symlinkSync(target, join(workspace, "files"));
      const doc = join(outside, "plan.txt");
      writeFileSync(doc, "the plan");
      const input = { path: doc, reason: "read the plan" };
      expect(await useFile(input)).toContain("queued");
      expect((await approveAndRetry(input)).result).not.toContain("Copied");
      expect(readdirSync(target)).toEqual([]);

      rmSync(join(workspace, "files"));
      expect(await useFile(input)).toContain("queued");
      expect((await approveAndRetry(input)).result).toContain("Copied");
      expect(readFileSync(join(workspace, "files", "plan.txt"), "utf8")).toBe("the plan");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  }, 60_000);
});
