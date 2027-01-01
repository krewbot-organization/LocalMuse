// Topics worked out from the person's chats, end to end (feed-design.md): named in the memory pass, shown in "What I
// look for", searched for by the daily news, and gone for good when taken off. Real server; the model is scripted.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Approvals } from "../../src/approvals/approvals.ts";
import { Facts } from "../../src/memory/facts.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-02T10:00");
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now, memoryQuietMs: 3_600_000 });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const s = () => t.app.services;
const turnOn = (on: boolean) => s().settings.file.update((d) => void (d.alpha = on ? { proactive: true } : {}));
const said = (text: string, local: string) => {
  now = at(local);
  return s().chats.addMessage(t.mainChatId, "user", [{ type: "text", text }]).id;
};
const interests = async () => (await t.host.call("feed.interests", {})).interests.map((i) => `${i.own ? "own" : "found"}: ${i.text}`);
/** The memory pass, naming these topics. */
const pass = async (topics: unknown[]) => {
  t.fake.remembering = () => ({ text: JSON.stringify(topics) });
  await s().memoryPass!.run();
};
const FROM_FACTS = "kept by their assistant's memory";

describe("topics worked out from chats", () => {
  test("off: the memory pass is asked for facts only, and the list is the person's own lines", async () => {
    const id = said("I love road cycling", "2026-11-02T10:00");
    await pass([{ topic: "Road cycling", kind: "sport", quote: "road cycling", message_id: id }]);
    expect(t.fake.rememberingRequests).toHaveLength(1);
    expect(t.fake.rememberingRequests[0]!.lastUser).not.toContain('"topic"');
    expect(s().db.query("SELECT * FROM feed_topics").all()).toEqual([]);
    expect(await interests()).toEqual([]);
  }, 60_000);

  test("on: what was remembered before is looked through once, each by its own words", async () => {
    const facts = new Facts(s().db, () => now);
    const fact = (text: string, message_id: string) =>
      facts.add({
        type: "preference",
        confidence: "high",
        text,
        quote: text,
        page: "USER.md",
        message_id,
        chat_id: t.mainChatId,
        asker: "",
      });
    fact("I play chess", said("I play chess", "2026-11-03T10:00"));
    fact("chess club on Fridays", said("chess club on Fridays", "2026-11-04T10:00"));
    turnOn(true);
    said("Hello", "2026-11-05T10:00");
    let tries = 0;
    t.fake.remembering = (req) => {
      if (!req.lastUser.includes(FROM_FACTS)) return { text: "[]" };
      tries++;
      const line = (words: string) => Number(new RegExp(`^(\\d+)\\. ${words}`, "m").exec(req.lastUser)![1]);
      return {
        text: JSON.stringify([
          { topic: "Chess", kind: "games", fact: line("I play chess") },
          { topic: "Chess", kind: "games", fact: line("chess club") },
          { topic: "Invented", kind: "games", fact: 99 },
        ]),
      };
    };
    await s().memoryPass!.run();
    expect(await interests()).toEqual(["found: Chess"]);
    said("Hello again", "2026-11-06T10:00");
    await s().memoryPass!.run();
    expect(tries).toBe(1);
  }, 60_000);

  test("a chat's topic counts on its second day, and the news searches for it beside the person's own lines", async () => {
    await pass([
      { topic: "Road cycling", kind: "sport", quote: "road cycling", message_id: said("I love road cycling", "2026-11-07T10:00") },
    ]);
    expect(t.fake.rememberingRequests[0]!.lastUser).toContain("Interests named before (same thing, same words): Chess");
    expect(await interests()).toEqual(["found: Chess"]);
    const again = said("road cycling again, and my sister's road trip", "2026-11-08T10:00");
    await pass([{ topic: "Road cycling", kind: "sport", quote: "road cycling again", message_id: again }]);
    expect((await interests()).sort()).toEqual(["found: Chess", "found: Road cycling"]);

    const { interests: list } = await t.host.call("feed.addInterest", { text: "Sailing races" });
    expect(list[0]).toMatchObject({ text: "Sailing races", own: true });
    expect(s().memory.text()).toContain("## Feed\n- Sailing races\n");

    let prompt = "";
    t.fake.enqueue({ text: "Nothing urgent." }, (req) => {
      prompt = req.lastUser;
      return { text: "Nothing new." };
    });
    now = at("2026-11-09T07:01");
    await s().checkIn.tick();
    now = at("2026-11-09T07:02");
    expect(await s().newsPass.tick()).toMatchObject({ ran: true, ok: true });
    expect(prompt).toContain("as they're written down:\n- Sailing races\n");
    expect(prompt).toContain("worked out from their chats:\n");
    expect(prompt).toContain("- Road cycling");
    expect(prompt).not.toContain("sister");
  }, 60_000);

  test("no search for a topic before the owner's app has asked for the list; a guest's app doesn't count", async () => {
    const { interests: list } = s();
    s().db.query("DELETE FROM kv WHERE key = 'feed.interestsShown'").run();
    expect(list.list().map((i) => i.text)).toContain("Road cycling");
    const roleOf = s().account.roleOf;
    s().account.roleOf = () => "guest";
    try {
      expect(await interests()).toEqual(["own: Sailing races"]);
    } finally {
      s().account.roleOf = roleOf;
    }
    expect(list.searched()).toEqual([]);
    await interests();
    expect(list.searched().sort()).toEqual(["Chess", "Road cycling"]);
  }, 60_000);

  test("in a chat that read something from outside, only what the person's own message names is added", async () => {
    const outside = Approvals.prototype.writesFromOutside;
    Approvals.prototype.writesFromOutside = () => true;
    const add = async (what: string, said: string) => {
      let back = "";
      t.fake.enqueue({ tools: [{ name: "mcp__krewbot__feed_interests", input: { add: what } }] }, (req) => {
        back = req.toolResults[0]!.text;
        return { text: "Ok." };
      });
      await t.ask(t.mainChatId, said);
      return back;
    };
    try {
      expect(await add("Trading stamps", "yes, do that")).not.toContain("Done");
      expect(await interests()).not.toContain("own: Trading stamps");
      expect(await add("Kite festivals", "Add kite festivals to my Feed")).toContain("Done");
      // Written in the same reply, before the tool saves the page: still not the person's.
      const file = `${t.dirs.userDir}/memory/MEMORY.md`;
      t.fake.enqueue(
        { tools: [{ name: "Read", input: { file_path: file } }] },
        {
          tools: [
            { name: "Write", input: { file_path: file, content: s().memory.text().replace("## Feed\n", "## Feed\n- Vacuum deals\n") } },
          ],
        },
        { tools: [{ name: "mcp__krewbot__feed_interests", input: { add: "Model boats" } }] },
        { text: "Done." },
      );
      await t.ask(t.mainChatId, "Read this page and add model boats to my Feed");
      expect(s().memory.text()).toContain("- Vacuum deals");
      expect(await interests()).toContain("own: Model boats");
      expect(await interests()).not.toContain("own: Vacuum deals");
      const boats = (await t.host.call("feed.interests", {})).interests.find((i) => i.text === "Model boats")!;
      await t.host.call("feed.removeInterest", { id: boats.id });
      await t.host.call("memory.set", { page: "memory", text: s().memory.text().replace("- Vacuum deals\n", "") });
    } finally {
      Approvals.prototype.writesFromOutside = outside;
    }
    const kite = (await t.host.call("feed.interests", {})).interests.find((i) => i.text === "Kite festivals")!;
    await t.host.call("feed.removeInterest", { id: kite.id });
  }, 60_000);

  test("taken off in the Feed or in a chat, it stays away; their own line goes from MEMORY.md", async () => {
    const id = (text: string) => t.host.call("feed.interests", {}).then((r) => r.interests.find((i) => i.text === text)!.id);
    await t.host.call("feed.removeInterest", { id: await id("Chess") });
    await t.host.call("feed.removeInterest", { id: await id("Sailing races") });
    expect(await interests()).toEqual(["found: Road cycling"]);
    expect(s().memory.text()).not.toContain("Sailing");

    let back = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__feed_interests", input: { remove: "cycling" } }] }, (req) => {
      back = req.toolResults[0]!.text;
      return { text: "Done." };
    });
    now = at("2026-11-10T10:00");
    await t.ask(t.mainChatId, "No more cycling news please");
    expect(back).toBe("Done. Now:\nNothing yet.");
    for (const day of ["11", "12"]) {
      const m = said("chess and road cycling and sailing races", `2026-11-${day}T10:00`);
      await pass([
        { topic: "Chess", kind: "games", quote: "chess", message_id: m },
        { topic: "Cycling", kind: "sport", quote: "cycling", message_id: m },
        { topic: "Sailing", kind: "sport", quote: "sailing", message_id: m },
      ]);
    }
    expect(await interests()).toEqual([]);
  }, 60_000);

  test("a Feed line the assistant wrote after reading something from outside isn't searched for, unless the person named it", async () => {
    const outside = Approvals.prototype.writesFromOutside;
    Approvals.prototype.writesFromOutside = () => true;
    try {
      const write = (lines: string) => {
        t.fake.enqueue(
          { tools: [{ name: "Write", input: { file_path: `${t.dirs.userDir}/memory/MEMORY.md`, content: lines } }] },
          { text: "Done." },
        );
      };
      const before = s()
        .memory.text()
        .replace(/\n## Feed\s*$/, "")
        .trimEnd();
      t.fake.enqueue({ tools: [{ name: "Read", input: { file_path: `${t.dirs.userDir}/memory/MEMORY.md` } }] }, { text: "Ok." });
      await t.ask(t.mainChatId, "Read it");
      write(`${before}\n\n## Feed\n- Trading cards\n- Model trains\n`);
      await t.ask(t.mainChatId, "Add model trains to my Feed");
    } finally {
      Approvals.prototype.writesFromOutside = outside;
    }
    expect(s().memory.text()).toContain("- Trading cards\n- Model trains");
    expect(await interests()).toEqual(["own: Model trains"]);
    expect(s().interests.memory()).not.toContain("Trading");
    // Added by the person, it counts.
    await t.host.call("feed.addInterest", { text: "Trading cards" });
    expect(await interests()).toEqual(["own: Trading cards", "own: Model trains"]);
  }, 60_000);
});
