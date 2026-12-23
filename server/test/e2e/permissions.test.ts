import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolPart } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tools = (m: { parts: unknown[] }) => m.parts.filter((p): p is ToolPart => (p as ToolPart).type === "tool");

describe("tools run for real", () => {
  test("a shell command runs in the workspace and shows as tool activity", async () => {
    t.fake.enqueue(
      {
        text: "Let me check.",
        tools: [{ name: "Bash", input: { command: "echo hello > made.txt && cat made.txt", description: "Make a file" } }],
      },
      (req) => ({ text: `The output was: ${req.toolResults[0]?.text.trim()}` }),
    );
    const reply = await t.ask(t.mainChatId, "make a file");
    const [tool] = tools(reply);
    expect(tool).toMatchObject({ rawName: "Bash", name: "Run a command", status: "done", summary: "Make a file" });
    expect(tool!.output).toContain("hello");
    expect(textOf(reply)).toContain("The output was: hello");
    expect(readFileSync(join(t.dirs.userDir, "workspace/made.txt"), "utf8")).toBe("hello\n");
  }, 60_000);

  // sandbox-exec is macOS only (CI runs this file on macOS too).
  test.skipIf(process.platform !== "darwin")(
    "the kernel sandbox blocks the shell outside the workspace, even if the guard allows the command",
    async () => {
      const outside = join(t.home, "Documents");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "private.txt"), "SECRET-CONTENT");
      t.fake.enqueue(
        { tools: [{ name: "Bash", input: { command: `cat ${outside}/private.txt; echo hi > ${outside}/new.txt` } }] },
        (req) => ({
          text: req.toolResults[0]!.text,
        }),
      );
      const reply = await t.ask(t.mainChatId, "read it");
      expect(textOf(reply)).toContain("Operation not permitted");
      expect(textOf(reply)).not.toContain("SECRET-CONTENT");
      expect(existsSync(join(outside, "new.txt"))).toBe(false);
    },
    60_000,
  );

  test("file tools outside the sandbox are denied by the guard, with the reason given to the model", async () => {
    t.fake.enqueue({ tools: [{ name: "Read", input: { file_path: join(t.home, "Documents/private.txt") } }] }, (req) => ({
      text: `Result: ${req.toolResults[0]!.text}`,
    }));
    const reply = await t.ask(t.mainChatId, "read the doc");
    expect(tools(reply)[0]!.status).toBe("denied");
    expect(textOf(reply)).toContain("is outside your sandbox");
    expect(textOf(reply)).toContain("call use_file");
  }, 60_000);

  test("Claude Code's built-in skills can be read, but not changed", async () => {
    const dir = join(`/tmp/claude-${process.getuid!()}/bundled-skills`, `krewbot-test-${process.pid}`, "dataviz");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "palette.md"), "PALETTE-TEXT");
    try {
      t.fake.enqueue(
        { tools: [{ name: "Read", input: { file_path: join(dir, "palette.md") } }] },
        (req) => ({
          text: `Read: ${req.toolResults[0]!.text}`,
          tools: [{ name: "Write", input: { file_path: join(dir, "palette.md"), content: "changed" } }],
        }),
        (req) => ({ text: `Write: ${req.toolResults[0]!.text}` }),
      );
      const reply = await t.ask(t.mainChatId, "use the dataviz skill");
      expect(tools(reply).map((x) => x.status)).toEqual(["done", "denied"]);
      expect(readFileSync(join(dir, "palette.md"), "utf8")).toBe("PALETTE-TEXT");
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  }, 60_000);

  test("extreme commands are denied outright and never run", async () => {
    t.fake.enqueue({ tools: [{ name: "Bash", input: { command: "touch marker.txt && sudo whoami" } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    const reply = await t.ask(t.mainChatId, "do it");
    expect(tools(reply)[0]!.status).toBe("denied");
    expect(textOf(reply)).toContain("Not allowed: sudo whoami");
    expect(existsSync(join(t.dirs.userDir, "workspace/marker.txt"))).toBe(false);
  }, 60_000);

  test("the agent can't read KrewBot's private data, even with full access", async () => {
    await t.host.call("settings.setFullAccess", { enabled: true });
    try {
      t.fake.enqueue(
        {
          tools: [
            { name: "Bash", input: { command: `cat "${t.dirs.dataDir}/secrets.json"` } },
            { name: "Read", input: { file_path: `${t.dirs.dataDir}/host-token` } },
          ],
        },
        (req) => ({ text: req.toolResults.map((r) => r.text).join(" | ") }),
      );
      const reply = await t.ask(t.mainChatId, "show secrets");
      expect(tools(reply).map((p) => p.status)).toEqual(["denied", "denied"]);
      expect(textOf(reply)).not.toContain("sk-ant");
    } finally {
      await t.host.call("settings.setFullAccess", { enabled: false });
    }
  }, 60_000);

  test("with full access the agent can work outside the workspace", async () => {
    mkdirSync(join(t.home, "Documents"), { recursive: true });
    writeFileSync(join(t.home, "Documents/private.txt"), "SECRET-CONTENT");
    await t.host.call("settings.setFullAccess", { enabled: true });
    try {
      t.fake.enqueue({ tools: [{ name: "Bash", input: { command: `cat ${t.home}/Documents/private.txt` } }] }, (req) => ({
        text: req.toolResults[0]!.text,
      }));
      expect(textOf(await t.ask(t.mainChatId, "now read it"))).toContain("SECRET-CONTENT");
    } finally {
      await t.host.call("settings.setFullAccess", { enabled: false });
    }
  }, 60_000);
});

describe("non-blocking approvals", () => {
  test("an external action is queued, the agent carries on, and approving runs exactly that action", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Approvals" });
    const command = "git push origin main";
    t.fake.enqueue(
      {
        tools: [
          { name: "Bash", input: { command } },
          { name: "Bash", input: { command: "echo other-work" } },
        ],
      },
      (req) => ({ text: `Results: ${req.toolResults.map((r) => r.text).join(" | ")}` }),
    );
    const reply = await t.ask(chat.id, "push and do other work");
    const [push, other] = tools(reply);
    expect(push!.status).toBe("awaiting_approval");
    expect(typeof push!.approvalId).toBe("number");
    expect(other!.status).toBe("done");
    expect(textOf(reply)).toContain(`queued as #${push!.approvalId}`);
    expect(textOf(reply)).toContain("other-work");

    const { approvals } = await t.host.call("approvals.list", { status: "pending" });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ id: push!.approvalId, action: command, chatId: chat.id, status: "pending" });

    // On approval the server posts "#N approved, do it now" and the agent retries the exact call: allowed once.
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain(`#${push!.approvalId} approved, do it now`);
        // The approved text ends the note, on its own line: nothing after it that a copy could take along.
        expect(req.lastUser).toMatch(new RegExp(`exactly as written:\\n${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\n|$)`));
        return { tools: [{ name: "Bash", input: { command } }] };
      },
      { text: "Pushed." },
    );
    await t.host.call("approvals.decide", { id: push!.approvalId!, decision: "approve" });
    const followUp = await t.host.waitFor(
      (e) =>
        e.type === "message.upserted" &&
        e.message.chatId === chat.id &&
        e.message.author === "agent" &&
        e.message.id > reply.id &&
        e.message.status === "complete",
      60_000,
    );
    if (followUp.type !== "message.upserted") throw new Error();
    const ran = tools(followUp.message)[0]!;
    expect(["done", "error"]).toContain(ran.status); // it ran (git fails: not a repo), it wasn't queued again
    // The note is for the agent: the chat shows the card's decision and the reply, not the note.
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.some((m) => m.author === "system")).toBe(false);
    const shown = t.host.events.filter(
      (e) => e.type === "message.upserted" && e.message.chatId === chat.id && e.message.author === "system",
    );
    expect(shown).toHaveLength(0);
    expect((await t.host.call("approvals.list", {})).approvals.find((a) => a.id === push!.approvalId)!.status).toBe("used");

    // The approval is single use: the same command asks again.
    t.fake.enqueue({ tools: [{ name: "Bash", input: { command } }] }, { text: "ok" });
    const again = await t.ask(chat.id, "push again");
    expect(tools(again)[0]!.status).toBe("awaiting_approval");
    expect(tools(again)[0]!.approvalId).not.toBe(push!.approvalId);
  }, 120_000);

  test("a rejection is passed to the agent on its next turn", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Reject" });
    t.fake.enqueue({ tools: [{ name: "Bash", input: { command: "ssh server uptime" } }] }, { text: "Queued." });
    const reply = await t.ask(chat.id, "check the server");
    const id = tools(reply)[0]!.approvalId!;
    await t.host.call("approvals.decide", { id, decision: "reject" });
    await expect(t.host.call("approvals.decide", { id, decision: "approve" })).rejects.toThrow("already rejected");
    t.fake.enqueue({ text: "Understood." });
    await t.ask(chat.id, "anything else?");
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain(`#${id} (ssh server uptime) was rejected by the user`);
  }, 60_000);

  test("any paired device can turn full access on with one tap, even with a passcode set (it only locks the app)", async () => {
    await t.host.call("passcode.set", { code: "2468" });
    const { link } = await t.host.call("pairing.create", {});
    const code = new URL(link).searchParams.get("d")!;
    const payload = JSON.parse(Buffer.from(code, "base64url").toString());
    const { pairDevice } = await import("../../src/client/client.ts");
    const phoneAuth = await pairDevice(t.baseUrl, payload.code, "Test iPhone", "iphone");
    const phone = await t.connect(t.baseUrl, phoneAuth.token);
    expect((await phone.call("settings.setFullAccess", { enabled: true })).info.fullAccess).toBe(true);
    expect((await phone.call("settings.setFullAccess", { enabled: false })).info.fullAccess).toBe(false);
    phone.close();
    await t.host.call("passcode.reset", {});
  });
});
