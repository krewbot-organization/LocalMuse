import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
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

const gitLog = async (dir: string) => {
  const p = Bun.spawn(["git", "log", "--format=%s"], { cwd: dir, stdout: "pipe" });
  return (await new Response(p.stdout).text()).trim().split("\n");
};

describe("memory wiki", () => {
  test("starts as a git repo with SOUL.md and MEMORY.md, nothing else (decided 2026-11-30)", async () => {
    const memory = join(t.dirs.userDir, "memory");
    expect(await gitLog(memory)).toEqual(["Set up memory"]);
    const pages = [...new Bun.Glob("*.md").scanSync(memory)].sort();
    expect(pages).toEqual(["MEMORY.md", "SOUL.md"]);
  });

  test("the agent edits memory with its file tools; the server commits once per reply and loads MEMORY.md and SOUL.md", async () => {
    const memory = join(t.dirs.userDir, "memory");
    const file = join(memory, "MEMORY.md");
    t.fake.enqueue(
      { tools: [{ name: "Read", input: { file_path: file } }] },
      {
        tools: [
          {
            name: "Edit",
            input: { file_path: file, old_string: "edit it here.\n", new_string: "edit it here.\n\n- Product lead in Milan\n" },
          },
        ],
      },
      { text: "Noted." },
    );
    const { chat } = await t.host.call("chats.create", { title: "Intro" });
    const reply = await t.ask(chat.id, "I'm a product lead in Milan");
    const statuses = reply.parts.filter((p): p is ToolPart => p.type === "tool").map((p) => p.status);
    expect(statuses).toEqual(["done", "done"]);
    expect(await gitLog(memory)).toEqual(['Reply in "Intro"', "Set up memory"]);

    // A reply that doesn't touch memory makes no commit.
    t.fake.enqueue({ text: "Hi again." });
    await t.ask(chat.id, "hello");
    expect((await gitLog(memory)).length).toBe(2);

    // Both pages are in every prompt: SOUL.md first, MEMORY.md last.
    const system = JSON.stringify(t.fake.mainRequests.at(-1)!.body.system);
    expect(system).toContain("Product lead in Milan");
    expect(system).toContain("You're not a chatbot.");
    expect(system.indexOf("You're not a chatbot.")).toBeLessThan(system.indexOf("Product lead in Milan"));
  }, 90_000);

  test("the user's edits from the app are committed, and the card shows and undoes only the assistant's change", async () => {
    const memory = join(t.dirs.userDir, "memory");
    await t.host.call("feed.instructions.set", { text: "# MEMORY.md\n\n- Likes tea\n" });
    expect((await gitLog(memory))[0]).toBe("Edit MEMORY.md");
    expect((await t.host.call("feed.instructions.get", {})).lastAgentChange).toBeUndefined();
    // The assistant's own change (a reply's commit) shows on the card, and Undo puts back the user's text.
    await Bun.write(join(memory, "MEMORY.md"), "# MEMORY.md\n\n- Likes tea\n- Vegetarian\n");
    await t.app.services.wiki.commitIfChanged('Reply in "Main"');
    const card = await t.host.call("feed.instructions.get", {});
    expect(card.lastAgentChange?.summary).toBe("Added “- Vegetarian”");
    expect((await t.host.call("feed.instructions.undo", {})).text).toBe("# MEMORY.md\n\n- Likes tea\n");
    await t.host.call("instructions.set", { text: "# SOUL.md\n\nBe brief.\n" });
    expect((await t.host.call("instructions.get", {})).text).toContain("Be brief.");
    expect((await gitLog(memory))[0]).toBe("Edit SOUL.md");
  });
});

describe("MCP endpoint", () => {
  test("the agent searches past chats and reads around a match", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Vendors" });
    t.fake.enqueue({ text: "Got it: Acme Robotics quoted 12k for the gripper." });
    await t.ask(chat.id, "Acme Robotics quoted 12k for the gripper");

    let matchId = "";
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__search_chats", input: { query: "gripper quote" } }] },
      (req) => {
        matchId = req.toolResults[0]!.text.match(/\[([a-z0-9]+)\]/)![1]!;
        return { tools: [{ name: "mcp__krewbot__read_chat", input: { messageId: matchId, before: 2, after: 2 } }] };
      },
      (req) => ({ text: `Found: ${req.toolResults[0]!.text}` }),
    );
    const reply = await t.ask(t.mainChatId, "what did Acme quote?");
    const toolParts = reply.parts.filter((p): p is ToolPart => p.type === "tool");
    expect(toolParts.map((p) => [p.name, p.status])).toEqual([
      ["Search chats", "done"],
      ["Read chat around a message", "done"],
    ]);
    expect(textOf(reply)).toContain('Chat "Vendors"');
    expect(textOf(reply)).toContain("Got it: Acme Robotics quoted 12k");
  }, 90_000);

  test("MCP tools are listed to the model, and the endpoint refuses callers without a turn token", async () => {
    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "hi");
    const toolNames = (t.fake.mainRequests.at(-1)!.body.tools as { name: string }[]).map((x) => x.name);
    expect(toolNames).toEqual(
      expect.arrayContaining(["mcp__krewbot__search_chats", "mcp__krewbot__read_chat", "mcp__krewbot__tailscale_status"]),
    );
    const res = await fetch(`${t.baseUrl}/mcp`, { method: "POST", body: "{}", headers: { authorization: "Bearer nope" } });
    expect(res.status).toBe(403);
  }, 60_000);

  test("Tailscale sign-in reports when Tailscale isn't available", async () => {
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__tailscale_sign_in", input: {} }] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = await t.ask(t.mainChatId, "set up remote access");
    expect(textOf(reply)).toContain("Tailscale is off");
  }, 60_000);
});

describe("model proxy", () => {
  test("only engines holding the dummy credential can use it", async () => {
    const res = await fetch(`${t.baseUrl}/model/v1/messages`, { method: "POST", body: "{}", headers: { authorization: "Bearer guess" } });
    expect(res.status).toBe(403);
  });

  test("it isn't reachable on the LAN listener", async () => {
    const res = await fetch(`${t.lanUrl}/model/v1/messages`, { method: "POST", tls: { rejectUnauthorized: false } } as RequestInit);
    expect(res.status).toBe(401); // treated as a normal client route: needs a device token
    const mcp = await fetch(`${t.lanUrl}/mcp`, { method: "POST", tls: { rejectUnauthorized: false } } as RequestInit);
    expect(mcp.status).toBe(401);
  });
});
