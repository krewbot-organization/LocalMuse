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
  const p = Bun.spawn(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "log", "--format=%s"], { cwd: dir, stdout: "pipe" });
  return (await new Response(p.stdout).text()).trim().split("\n");
};

describe("memory wiki", () => {
  test("starts as a git repo with SOUL.md, USER.md, MEMORY.md and NOW.md, an empty pages folder and an index (design §7)", async () => {
    const memory = join(t.dirs.userDir, "memory");
    expect(await gitLog(memory)).toEqual(["Set up memory"]);
    const pages = [...new Bun.Glob("*.md").scanSync(memory)].sort();
    expect(pages).toEqual(["INDEX.md", "MEMORY.md", "NOW.md", "SOUL.md", "USER.md"]);
    // The index is rebuilt on every commit and never committed.
    const tracked = Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "ls-files"], { cwd: memory })
      .stdout.toString()
      .trim()
      .split("\n")
      .sort();
    expect(tracked).toEqual(["MEMORY.md", "NOW.md", "SOUL.md", "USER.md"]);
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

    // Both pages are in every prompt: SOUL.md in the instructions, MEMORY.md after them (here as the change since the chat began).
    const { system: instructions, messages } = t.fake.mainRequests.at(-1)!.body;
    const system = JSON.stringify([instructions, messages]);
    expect(system).toContain("Product lead in Milan");
    expect(system).toContain("You're not a chatbot.");
    expect(system.indexOf("You're not a chatbot.")).toBeLessThan(system.indexOf("Product lead in Milan"));
  }, 90_000);

  test("the cards: the user's edits are committed, and only the assistant's change shows, with Undo (2026-11-30)", async () => {
    const memory = join(t.dirs.userDir, "memory");
    const set = await t.host.call("memory.set", { page: "memory", text: "# MEMORY.md\n\n- Likes tea\n" });
    expect((await gitLog(memory))[0]).toBe("Edit MEMORY.md");
    expect(set).toMatchObject({ text: "# MEMORY.md\n\n- Likes tea\n" });
    expect(set.changedAt).toBeNumber();
    expect(set.lastAgentChange).toBeUndefined();
    // The assistant's own change (a reply's commit) shows on the card, and Undo puts back the user's text.
    await Bun.write(join(memory, "MEMORY.md"), "# MEMORY.md\n\n- Likes tea\n- Vegetarian\n");
    await t.app.services.wiki.commitIfChanged('Reply in "Main"');
    const card = await t.host.call("memory.get", { page: "memory" });
    expect(card.lastAgentChange?.summary).toBe("Added “- Vegetarian”");
    expect((await t.host.call("memory.undo", { page: "memory" })).text).toBe("# MEMORY.md\n\n- Likes tea\n");
    await t.host.call("memory.set", { page: "soul", text: "# SOUL.md\n\nBe brief.\n" });
    expect((await t.host.call("memory.get", { page: "soul" })).text).toContain("Be brief.");
    expect((await gitLog(memory))[0]).toBe("Edit SOUL.md");
  });

  test("a Settings save owns one page and one revision", async () => {
    const page = "user";
    const original = await t.host.call("memory.get", { page });
    expect(original.revision).toBeString();
    const results = await Promise.allSettled(
      ["left", "right"].map((text) => t.host.call("memory.set", { page, text, revision: original.revision })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const file = join(t.dirs.userDir, "memory", "USER.md");
    await Bun.write(file, "Local edit\n");
    await t.host.call("memory.set", { page: "now", text: "Today" });
    expect((await t.host.call("memory.get", { page })).lastAgentChange).toBeUndefined();
    expect((await t.host.call("memory.undo", { page })).text).toBe("Local edit\n");
    await t.host.call("memory.set", { page, text: original.text });
  });

  test("an old Memory card cannot undo a later assistant change", async () => {
    const file = join(t.dirs.userDir, "memory", "MEMORY.md");
    const page = "memory";
    await Bun.write(file, "# MEMORY.md\n- First\n");
    await t.app.services.wiki.commitIfChanged('Reply in "Main"');
    const old = await t.host.call("memory.get", { page });
    const text = "# MEMORY.md\n- Second\n";
    await Bun.write(file, text);
    await t.app.services.wiki.commitIfChanged('Reply in "Main"');
    const result = await t.host.call("memory.undo", { page, revision: old.lastAgentChange?.revision });
    expect(result.text).toBe(text);
    expect(result.lastAgentChange?.revision).not.toBe(old.lastAgentChange?.revision);
  });

  test("a manual edit survives overlapping Undo in either order", async () => {
    for (const editFirst of [true, false]) {
      await Bun.write(join(t.dirs.userDir, "memory", "MEMORY.md"), "# MEMORY.md\n- Rome\n");
      await t.app.services.wiki.commitIfChanged('Reply in "Main"');
      const text = "# MEMORY.md\n- Turin\n";
      const save = () => t.host.call("memory.set", { page: "memory", text });
      const undo = () => t.host.call("memory.undo", { page: "memory" });
      await Promise.all(editFirst ? [save(), undo()] : [undo(), save()]);
      expect((await t.host.call("memory.get", { page: "memory" })).text).toBe(text);
    }
  });

  test("when the assistant changes SOUL.md, the chat says so with a button that opens it, and its Undo puts it back (2026-11-30)", async () => {
    const memory = join(t.dirs.userDir, "memory");
    const soul = join(memory, "SOUL.md");
    const before = (await t.host.call("memory.get", { page: "soul" })).text;
    t.fake.enqueue(
      { tools: [{ name: "Edit", input: { file_path: soul, old_string: "Be brief.", new_string: "Be brief. Use metric units." } }] },
      { text: "Done: I'll use metric units from now on, and I noted it in my soul." },
    );
    const { chat } = await t.host.call("chats.create", { title: "Units" });
    await t.ask(chat.id, "Always use metric units, make it part of who you are");
    const notes = (await t.host.call("messages.list", { chatId: chat.id })).messages.flatMap((m) =>
      m.parts.filter((p) => p.type === "card" && p.card === "notice"),
    ) as Array<{ notice: { text: string; action?: { kind: string } } }>;
    expect(notes.at(-1)!.notice).toMatchObject({
      text: "I updated my soul: Changed to “Be brief. Use metric units.”",
      action: { kind: "showSoul" },
    });
    expect((await t.host.call("memory.undo", { page: "soul" })).text).toBe(before);
  }, 60_000);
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
