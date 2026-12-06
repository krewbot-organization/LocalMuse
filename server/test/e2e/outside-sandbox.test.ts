// Installing a tool the sandbox can't (decisions of 2026-11-15): run_outside_sandbox asks with a card that
// allows the command once or turns full access on; the server then runs it. The real server, the real engine,
// the real protocol client; a scripted model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({});
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

async function agentCalls(input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [tool("run_outside_sandbox", input)] }, (req) => ({ text: lastResult(req) }));
  return textOf(await t.ask(t.mainChatId, "please install it"));
}

/** Approves #id from the host (as the user would on the card) and waits for the agent's call to run. */
async function approveAndRun(id: number, input: Record<string, unknown>, expected: string, fullAccess?: boolean): Promise<string> {
  t.fake.enqueue({ tools: [tool("run_outside_sandbox", input)] }, (req) => ({ text: lastResult(req) }));
  const done = t.host.waitFor(
    (e) =>
      e.type === "message.upserted" &&
      e.message.status === "complete" &&
      textOf(e.message).startsWith("Ran outside the sandbox") &&
      textOf(e.message).includes(expected),
    60_000,
  );
  await t.host.call("approvals.decide", { id, decision: "approve", ...(fullAccess ? { fullAccess: true } : {}) });
  const event = await done;
  const reply = event.type === "message.upserted" ? textOf(event.message) : "";
  await t.app.services.turns.idle(t.mainChatId);
  return reply;
}

const pendingFor = async (command: string) =>
  (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.action.includes(command))!;

describe("run_outside_sandbox", () => {
  // Security review 2026-11-25 and the owner, 2026-11-26: starting an app crosses the sandbox, and its card has
  // an Always for that app, web links or one kind of file. Not run here: it would open an app on the Mac.
  test("opening a document or an app: the card's Always is for that kind of file or that app", async () => {
    for (const [command, kind, scope] of [
      ["open ~/Documents/a.pdf", "open-apps", ".pdf files"],
      [`osascript -e 'tell application "Notes" to activate'`, "control-apps", "Notes"],
    ] as const) {
      expect(await agentCalls({ command, reason: "a test" })).toContain("queued as #");
      const card = await pendingFor(command);
      expect(card).toMatchObject({ kind, scope });
      await t.host.call("approvals.decide", { id: card.id, decision: "reject" });
    }
  }, 60_000);

  test("a command that runs the workspace's own scripts says so on its card", async () => {
    const ws = join(t.dirs.userDir, "workspace");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, "Makefile"), "all:\n\techo made\n");
    try {
      expect(await agentCalls({ command: "make all", reason: "build it" })).toContain("queued as #");
      const card = await pendingFor("make all");
      expect(card.action).toBe("Run outside the sandbox: make all (build it)\nRuns scripts from your assistant's workspace");
      await t.host.call("approvals.decide", { id: card.id, decision: "reject" });
    } finally {
      rmSync(join(ws, "Makefile"), { force: true });
    }
  }, 60_000);

  test("allowed once: the server runs that command and full access stays off", async () => {
    const input = { command: "echo outside-$((40+2))", reason: "a test" };
    expect(await agentCalls(input)).toContain("queued as #");
    const pending = await pendingFor("outside-");
    // One tap from any device; a one-word-ish echo isn't a prefix worth Always (decisions of 2026-11-15).
    expect(pending).toMatchObject({ tool: "run_outside_sandbox", kind: "run-outside", offersFullAccess: true });
    expect(pending.critical).toBeUndefined();
    expect(pending.action).toBe("Run outside the sandbox: echo outside-$((40+2)) (a test)");
    const reply = await approveAndRun(pending.id, input, "outside-42");
    expect(reply).toContain("exit code 0");
    expect(reply).toContain("outside-42");
    expect((await t.host.call("server.info", {})).fullAccess).toBe(false);
    // Used: the same call asks again.
    expect(await agentCalls(input)).toContain("queued as #");
    const again = await pendingFor("outside-");
    await t.host.call("approvals.decide", { id: again.id, decision: "reject" });
  }, 120_000);

  test("full access from the card: turned on, then the command runs", async () => {
    const input = { command: "echo full-access-ok", reason: "a test" };
    expect(await agentCalls(input)).toContain("queued as #");
    const pending = await pendingFor("full-access-ok");
    const reply = await approveAndRun(pending.id, input, "full-access-ok", true);
    expect(reply).toContain("full-access-ok");
    expect((await t.host.call("server.info", {})).fullAccess).toBe(true);
    // Security review 2026-12-06: with full access on, what it still closes (git's global config, a startup file,
    // deleting the user's files, driving an app) has a card that works; git's config keeps its own kind and Always.
    expect(await agentCalls({ command: "git config --global user.name Alex", reason: "set up the repo" })).toContain("queued as #");
    const git = await pendingFor("git config --global");
    expect(git).toMatchObject({ kind: "edit-git-config", offersAlways: true });
    await t.host.call("approvals.decide", { id: git.id, decision: "reject" });
    // Deleting in one of the user's folders: an Always for that folder; a whole folder always asks (owner,
    // 2026-12-06). Rejected here: nothing is deleted.
    expect(await agentCalls({ command: "rm ~/Documents/krewbot-test-nothing.pdf", reason: "clean up" })).toContain("queued as #");
    const del = await pendingFor("krewbot-test-nothing.pdf");
    expect(del).toMatchObject({
      kind: "delete-user-files",
      scope: "~/Documents",
      offersAlways: true,
      alwaysLabel: "Always allow deleting in ~/Documents",
    });
    await t.host.call("approvals.decide", { id: del.id, decision: "reject" });
    expect(await agentCalls({ command: "rm -rf ~/Documents/*", reason: "clean up" })).toContain("queued as #");
    const wipe = await pendingFor("rm -rf ~/Documents/*");
    expect(wipe).toMatchObject({ kind: "wipe-folder" });
    expect(wipe.offersAlways).toBeUndefined();
    await t.host.call("approvals.decide", { id: wipe.id, decision: "reject" });
    // A file in a folder macOS guards is copied from KrewBot's side, with no card: the engine doesn't have
    // KrewBot's macOS permissions. (Only where the engine is sandboxed: macOS.)
    if (process.platform === "darwin") await guardedFolderCopy();
    await t.host.call("settings.setFullAccess", { enabled: false });
  }, 120_000);

  async function guardedFolderCopy() {
    mkdirSync(join(t.home, "Documents"), { recursive: true });
    writeFileSync(join(t.home, "Documents", "report.txt"), "the report");
    t.fake.enqueue({ tools: [tool("use_file", { path: "~/Documents/report.txt", reason: "a test" })] }, (req) => ({
      text: lastResult(req),
    }));
    expect(textOf(await t.ask(t.mainChatId, "read my report"))).toContain("Copied");
    const other = join(t.home, "notes.txt");
    writeFileSync(other, "elsewhere");
    t.fake.enqueue({ tools: [tool("use_file", { path: other, reason: "a test" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "read my notes"))).toContain("where it is.");
  }

  test("what's refused stays refused, and only this card can turn full access on", async () => {
    expect(await agentCalls({ command: "sudo rm -rf /tmp/x", reason: "a test" })).toContain(
      "It's on the forbidden list, so no card can allow it",
    );
    t.fake.enqueue({ tools: [tool("settings_update", { change: { fullAccess: true } })] }, (req) => ({ text: lastResult(req) }));
    await t.ask(t.mainChatId, "turn on full access");
    const settings = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "settings_update")!;
    expect(settings.offersFullAccess).toBeUndefined();
    await expect(t.host.call("approvals.decide", { id: settings.id, decision: "approve", fullAccess: true })).rejects.toThrow(
      "Only an approval that offers it",
    );
    await t.host.call("approvals.decide", { id: settings.id, decision: "reject" });
  }, 120_000);
});
