// Memory the Muse way, step 1 (design §7, decided 2026-12-02): the after-chat pass turns what the user said into facts
// and bullets, checked against the messages; the user's edits win; the index follows every change; a reply's own
// memory lines are facts too; and the prompt carries USER.md, MEMORY.md and the index.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Fact } from "../../src/memory/facts.ts";
import type { Message } from "../../src/protocol/models.ts";
import { PASS_CURSOR } from "../../src/memory/pass.ts";
import { kvGet } from "../../src/db/database.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
let memory: string;
beforeAll(async () => {
  t = await startTestServer({ memoryQuietMs: 200 });
  memory = join(t.dirs.userDir, "memory");
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const read = (name: string) => (existsSync(join(memory, name)) ? readFileSync(join(memory, name), "utf8") : "");
const facts = () => t.app.services.db.query("SELECT * FROM facts ORDER BY id").all() as Fact[];
const gitLog = () =>
  Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "log", "--format=%s"], { cwd: memory })
    .stdout.toString()
    .trim()
    .split("\n");
const userMessage = async (chatId: string, text: string) => {
  const { messages } = await t.host.call("messages.list", { chatId });
  const m = messages.find((m: Message) => m.author === "user" && m.parts[0]?.type === "text" && m.parts[0].text === text);
  return m!.id;
};

describe("the after-chat pass", () => {
  test("keeps only facts whose quote is in what the user said, writes pages and the index, never SOUL.md", async () => {
    const soul = read("SOUL.md");
    const { chat } = await t.host.call("chats.create", { title: "Family" });
    t.fake.enqueue({ text: "Nice, a nurse in Milan." });
    const said = "My sister Anna is a nurse in Milan, and I'm vegetarian.";
    let id = "";
    t.fake.remembering = () => {
      const quote = (q: string) => ({ quote: q, message_id: id });
      return {
        text: JSON.stringify([
          {
            type: "relationship",
            confidence: "high",
            text: "Anna, the user's sister, is a nurse in Milan",
            page: "pages/anna.md",
            line1: "Anna: the user's sister, a nurse in Milan. Also: sorella",
            ...quote("My sister Anna is a nurse in Milan"),
          },
          { type: "preference", confidence: "high", text: "Vegetarian", page: "USER.md", ...quote("I'm vegetarian") },
          // An invented quote, SOUL.md, and a path out of pages/: all dropped.
          { type: "fact", confidence: "high", text: "Anna moved to Rome", page: "MEMORY.md", ...quote("Anna moved to Rome") },
          { type: "fact", confidence: "high", text: "Be terse", page: "SOUL.md", ...quote("I'm vegetarian") },
          { type: "fact", confidence: "high", text: "x", page: "pages/../SOUL.md", ...quote("I'm vegetarian") },
        ]),
      };
    };
    const ask = t.ask(chat.id, said);
    id = await until("the user's message", () => userMessage(chat.id, said).catch(() => undefined));
    await ask;

    await until("the pass's commit", () => gitLog()[0] === 'Memory from "Family"');
    // What it read: the user's message and the reply, with USER.md and MEMORY.md; its own prompt, no tools used.
    const req = t.fake.rememberingRequests[0]!;
    expect(req.lastUser).toContain(said);
    expect(req.lastUser).toContain("Nice, a nurse in Milan.");
    expect(req.lastUser).toContain("<USER.md>");

    expect(read("pages/anna.md")).toBe(
      "Anna: the user's sister, a nurse in Milan. Also: sorella\n\n- Anna, the user's sister, is a nurse in Milan\n",
    );
    expect(read("USER.md")).toContain("- Vegetarian\n");
    expect(read("MEMORY.md")).not.toContain("Rome");
    expect(read("SOUL.md")).toBe(soul);
    expect(read("INDEX.md")).toBe("[[anna]] Anna: the user's sister, a nurse in Milan. Also: sorella\n");
    expect(facts().map((f) => [f.text, f.page, f.message_id, f.status])).toEqual([
      ["Anna, the user's sister, is a nurse in Milan", "pages/anna.md", id, "active"],
      ["Vegetarian", "USER.md", id, "active"],
    ]);
    await until("the cursor past the message", () => kvGet(t.app.services.db, PASS_CURSOR)! >= id);

    // The next prompt carries USER.md and the index's top lines, after SOUL.md. The chat has run: they come as notes.
    t.fake.enqueue({ text: "Hi." });
    await t.ask(chat.id, "hello");
    const { system: instructions, messages } = t.fake.mainRequests.at(-1)!.body;
    const system = JSON.stringify([instructions, messages]);
    expect(system).toContain("- Vegetarian");
    expect(system).toContain("[[anna]] Anna: the user's sister");
    expect(system.indexOf("You're not a chatbot.")).toBeLessThan(system.indexOf("- Vegetarian"));
    // And the apps list the page.
    const { pages } = await t.host.call("memory.list", {});
    expect(pages).toEqual([{ page: "pages/anna.md", title: "Anna: the user's sister, a nurse in Milan. Also: sorella" }]);
  }, 90_000);

  test("the user's edits win: a line they changed is never rewritten, and the fact they took out is retracted", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Drinks" });
    let id = "";
    let answer: unknown[] = [];
    t.fake.remembering = () => ({ text: JSON.stringify(answer.map((f) => ({ ...(f as object), message_id: id }))) });

    t.fake.enqueue({ text: "Tea it is." });
    answer = [{ type: "preference", confidence: "high", text: "Drinks tea", quote: "I drink tea", page: "USER.md" }];
    const first = t.ask(chat.id, "I drink tea");
    id = await until("message", () => userMessage(chat.id, "I drink tea").catch(() => undefined));
    await first;
    await until("tea", () => read("USER.md").includes("- Drinks tea\n"));
    const tea = facts().find((f) => f.text === "Drinks tea")!;

    // The user rewrites that line on the card: the fact behind the old line is retracted.
    const edited = read("USER.md").replace("- Drinks tea\n", "- Drinks tea, never coffee\n");
    await t.host.call("memory.set", { page: "user", text: edited });
    expect(facts().find((f) => f.id === tea.id)!.status).toBe("retracted");
    expect(read("INDEX.md")).toContain("[[anna]]"); // the index is rebuilt by the edit's commit too

    // A later fact that "replaces" the old one doesn't touch the user's line: it goes in as its own bullet.
    t.fake.enqueue({ text: "Green tea, noted." });
    answer = [
      { type: "preference", confidence: "high", text: "Drinks green tea", quote: "green tea now", page: "USER.md", replaces: "Drinks tea" },
    ];
    const second = t.ask(chat.id, "Actually green tea now");
    id = await until("message", () => userMessage(chat.id, "Actually green tea now").catch(() => undefined));
    await second;
    await until("green tea", () => read("USER.md").includes("- Drinks green tea\n"));
    expect(read("USER.md")).toContain("- Drinks tea, never coffee\n");
  }, 90_000);

  test("a newer fact replaces the pass's own line in place; the same fact said again is reinforced, not repeated", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Work" });
    let answer: unknown[] = [];
    let id = "";
    t.fake.remembering = () => ({ text: JSON.stringify(answer.map((f) => ({ ...(f as object), message_id: id }))) });
    const say = async (text: string) => {
      t.fake.enqueue({ text: "Noted." });
      const asked = t.ask(chat.id, text);
      id = await until("message", () => userMessage(chat.id, text).catch(() => undefined));
      await asked;
    };

    answer = [{ type: "fact", confidence: "high", text: "Works at Acme", quote: "I work at Acme", page: "MEMORY.md" }];
    await say("I work at Acme");
    await until("Acme", () => read("MEMORY.md").includes("- Works at Acme\n"));

    answer = [
      {
        type: "fact",
        confidence: "high",
        text: "Works at Initech",
        quote: "moved to Initech",
        page: "MEMORY.md",
        replaces: "Works at Acme",
      },
    ];
    await say("I moved to Initech last week");
    await until("Initech", () => read("MEMORY.md").includes("- Works at Initech\n"));
    expect(read("MEMORY.md")).not.toContain("Acme");
    const acme = facts().find((f) => f.text === "Works at Acme")!;
    const initech = facts().find((f) => f.text === "Works at Initech")!;
    expect([acme.status, initech.replaces]).toEqual(["superseded", acme.id]);

    answer = [{ type: "fact", confidence: "high", text: "Works at Initech", quote: "Initech", page: "MEMORY.md" }];
    await say("Busy day at Initech");
    await until("reinforced", () => facts().find((f) => f.id === initech.id)!.reinforced_at !== null);
    expect(read("MEMORY.md").match(/Works at Initech/g)).toHaveLength(1);
  }, 90_000);

  test("moving a bullet on the card keeps its fact", async () => {
    const page = read("MEMORY.md");
    const fact = facts().find((f) => f.text === "Works at Initech" && f.status === "active")!;
    const moved = page.replace("- Works at Initech\n", "") + "\n## Work\n- Works at Initech\n";
    await t.host.call("memory.set", { page: "memory", text: moved });
    expect(facts().find((f) => f.id === fact.id)!.status).toBe("active");
  });

  test("a failed run keeps the cursor, and the next run reads the same messages", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Gym" });
    t.fake.remembering = () => ({ refuse: { status: 500, body: { type: "error", error: { type: "api_error", message: "down" } } } });
    t.fake.enqueue({ text: "Great." });
    t.fake.remembering = () => ({ text: "[]" });
    await t.app.services.memoryPass!.run(); // earlier tests' chats read, so the cursor is settled
    t.fake.remembering = () => ({ refuse: { status: 500, body: { type: "error", error: { type: "api_error", message: "down" } } } });
    const before = kvGet(t.app.services.db, PASS_CURSOR);
    await t.ask(chat.id, "I climb on Tuesdays");
    await until("a failed pass", () => t.fake.rememberingRequests.length > 0);
    await Bun.sleep(500);
    expect(kvGet(t.app.services.db, PASS_CURSOR)).toBe(before);

    const id = await userMessage(chat.id, "I climb on Tuesdays");
    t.fake.remembering = () => ({
      text: JSON.stringify([
        { type: "event", confidence: "high", text: "Climbs on Tuesdays", quote: "I climb on Tuesdays", message_id: id, page: "MEMORY.md" },
      ]),
    });
    await t.app.services.memoryPass!.run();
    expect(read("MEMORY.md")).toContain("- Climbs on Tuesdays\n");
    expect(kvGet(t.app.services.db, PASS_CURSOR)! >= id).toBe(true);
  }, 90_000);
});

describe("a reply's own memory lines", () => {
  test("are facts from the user's message, with no model call", async () => {
    const file = join(memory, "MEMORY.md");
    t.fake.enqueue(
      { tools: [{ name: "Read", input: { file_path: file } }] },
      {
        tools: [
          {
            name: "Edit",
            input: { file_path: file, old_string: "edit it here.\n", new_string: "edit it here.\n\n- Allergic to peanuts\n" },
          },
        ],
      },
      { text: "Remembered." },
    );
    const { chat } = await t.host.call("chats.create", { title: "Health" });
    await t.ask(chat.id, "Remember that I'm allergic to peanuts");
    const id = await userMessage(chat.id, "Remember that I'm allergic to peanuts");
    const fact = await until("the fact", () => facts().find((f) => f.text === "Allergic to peanuts"));
    expect([fact.page, fact.message_id, fact.status]).toEqual(["MEMORY.md", id, "active"]);
  }, 90_000);
});

describe("the memory pages over RPC", () => {
  test("USER.md and pages/<slug>.md by name; anything else is refused", async () => {
    expect((await t.host.call("memory.get", { page: "user" })).text).toStartWith("# USER.md");
    expect((await t.host.call("memory.get", { page: "pages/anna.md" })).text).toStartWith("Anna:");
    for (const page of ["pages/../SOUL.md", "SOUL.md", "pages/Anna.md", "/etc/passwd"])
      await expect(t.host.call("memory.get", { page })).rejects.toThrow();
  });
});
