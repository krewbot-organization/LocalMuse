// Ideas on a real server with the scripted model.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { CATALOG, type IdeaNeed, STARTERS, works } from "../../src/ideas/catalog.ts";
import { type IdeaInput, MAX_LIVE_PERSONAL } from "../../src/ideas/ideas.ts";
import { manualPage } from "../../src/mcp/tools/manual.ts";
import type { Idea } from "../../src/protocol/models.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-12-07T06:30");

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const toolNames = (req: { body: { tools?: Array<{ name: string }> } }) => (req.body.tools ?? []).map((x) => x.name);

const idea = (n: number, extra: Record<string, unknown> = {}) => ({
  emoji: "⚽",
  title: `Posso aggiornare la tua Space Serie A ${n}`,
  summary: "Ogni giornata con orari e canale, così non ne perdi una.",
  howItWorks: "Aggiorno la Space ogni lunedì e ti ricordo le partite dell'Inter un'ora prima.",
  parts: [
    { kind: "space", title: "Serie A", detail: "Orari e canali della settimana" },
    { kind: "schedule", title: `Promemoria ${n}`, detail: "Un'ora prima di ogni partita dell'Inter" },
  ],
  instructions: `Space part: update the serie-a Space with this week's kickoffs. Schedule part: create reminders. [instr ${n}]`,
  basis: "Space serie-a and the To-do item about the derby tickets",
  ...extra,
});

const pass = (local: string) => {
  now = at(local);
  return t.app.services.ideasPass.tick();
};
const checkIn = async (local: string) => {
  now = at(local);
  t.fake.enqueue({ text: "Nothing urgent." });
  return t.app.services.checkIn.tick();
};
const list = async () => (await t.host.call("ideas.list", {})).ideas;

describe("Ideas", () => {
  test("Ideas is stable and cannot be switched off through alpha settings", async () => {
    const info = await t.host.call("server.info", {});
    expect(info.alpha?.some((feature) => feature.id === "ideas")).toBe(false);
    await expect(t.host.call("settings.setAlpha", { id: "ideas", enabled: false })).rejects.toThrow("Alpha feature");
    expect(manualPage("features")).toContain("## Ideas");
    expect((await list()).length).toBeGreaterThan(0);
  });

  let personal: Idea[] = [];

  test("the catalog lists in its order, without what needs something not set up", async () => {
    const setUp = t.app.services.ideasSetUp();
    expect(setUp.has("mail")).toBe(false); // no mail account in the test server
    const ideas = await list();
    const expected = CATALOG.filter((c) => works(c, setUp)).map((c) => `catalog:${c.slug}`);
    expect(ideas.map((i) => i.id)).toEqual(expected);
    expect(ideas.map((i) => i.id)).not.toContain("catalog:inbox-plan");
    expect(ideas[0]).toMatchObject({ kind: "catalog", section: "Everyday", state: "new" });
    // Instructions never leave the server.
    expect(JSON.stringify(ideas)).not.toContain("instructions");
    expect(JSON.stringify(ideas)).not.toContain("USER.md");
  });

  test("the first chat's ideas: always three with nothing set up, in order, and a started one gives way to the next", () => {
    const starters = (setUp: IdeaNeed[]) =>
      t.app.services.ideas
        .list(new Set(setUp))
        .filter((i) => i.starter !== undefined && i.state === "new")
        .sort((a, b) => a.starter! - b.starter!)
        .slice(0, 3)
        .map((i) => i.id);
    expect(STARTERS.filter((s) => !CATALOG.some((c) => c.slug === s))).toEqual([]);
    expect(starters([])).toEqual(["catalog:birthdays", "catalog:trip", "catalog:meal-plan"]);
    expect(starters(["search"])).toEqual(["catalog:birthdays", "catalog:compare", "catalog:trip"]);
    // Documents: the Mac or mail, either is enough.
    expect(starters(["mac"])).toEqual(["catalog:documents", "catalog:birthdays", "catalog:trip"]);
    expect(starters(["mail"])).toEqual(["catalog:subscriptions", "catalog:documents", "catalog:birthdays"]);
    // The place goes with the event a start sends, too.
    expect(t.app.services.ideas.get("catalog:trip").starter).toBe(4);
  });

  test("one tap in the first chat sets up nothing that comes back by itself: those ideas ask first", () => {
    const schedules = CATALOG.filter((c) => STARTERS.includes(c.slug) && c.parts.some((p) => p.kind === "schedule"));
    expect(schedules.map((c) => c.slug)).toEqual(expect.arrayContaining(["subscriptions", "documents", "birthdays"]));
    for (const c of schedules)
      expect(c.instructions, c.slug).toMatch(
        /Set nothing up (in this answer: show the list, then ask once|before they answer)|Ask the user only what you need/,
      );
  });

  test("the pass runs once a day after the morning check-in, with its tools only, within its caps and step limit", async () => {
    await t.app.services.memoryPage("USER.md").set("# USER.md\n\n- Lives in Milan, supports Inter\n");
    await t.app.services.memoryPage("NOW.md").set("# NOW.md\n\n- Buying derby tickets\n");
    t.app.services.tracking.track(t.mainChatId, { title: "Biglietti per il derby", status: "In vendita da venerdì" });
    t.app.services.spaces.save("serie-a", "Serie A 2026/27", "<!doctype html><html><body><p>Serie A</p></body></html>");

    expect(await checkIn("2026-12-07T07:01")).toMatchObject({ ran: true, morning: true });
    expect(t.app.services.ideasPass.nextDueAt()).toBe(now);
    const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
    t.fake.enqueue(
      (req) => {
        expect(req.body.model).toBe("claude-haiku-5-5");
        expect(req.lastUser).toContain("[KrewBot ideas pass]");
        expect(req.lastUser).toContain("Lives in Milan, supports Inter");
        expect(req.lastUser).toContain("Buying derby tickets");
        expect(req.lastUser).toContain("“Biglietti per il derby”: In vendita da venerdì");
        expect(req.lastUser).toContain("serie-a: “Serie A 2026/27”");
        expect(req.lastUser).toContain("No live ideas.");
        expect(req.lastUser).toMatch(/Set up: [^\n]*web search/);
        expect(req.lastUser).toMatch(/Not set up: [^\n]*mail/);
        // Its own prompt: SOUL.md and MEMORY.md.
        expect(JSON.stringify(req.body.system)).toContain("You're not a chatbot.");
        // Offered only what it may use: no files, web or skills it would be refused (a wasted model call each).
        // (Claude Code's own placeholder, "never call this tool", comes with any run that has no built-in tools.)
        expect(
          toolNames(req)
            .filter((n) => n !== "DeferredToolPlaceholder")
            .sort(),
        ).toEqual(["mcp__krewbot__idea_add", "mcp__krewbot__idea_list", "mcp__krewbot__idea_retire"]);
        return {
          tools: [
            tool("idea_add", idea(1)),
            tool("idea_add", idea(2, { expiresOn: "2026-12-09" })),
            tool("idea_add", idea(9, { emoji: "ab" })),
            tool("idea_list", {}),
            { name: "Read", input: { file_path: "/etc/hosts" } },
          ],
        };
      },
      (req) => {
        const texts = req.toolResults.map((r) => r.text);
        expect(texts.filter((x) => x.startsWith("Added idea_"))).toHaveLength(2);
        expect(texts).toContainEqual(expect.stringContaining("emoji must be one emoji"));
        // A tool it wasn't offered does nothing.
        expect(texts.join("\n")).not.toContain("localhost");
        return { tools: [tool("idea_add", idea(3)), tool("idea_add", idea(4))] };
      },
      (req) => {
        const texts = req.toolResults.map((r) => r.text);
        expect(texts.filter((x) => x.startsWith("Added idea_"))).toHaveLength(1);
        expect(texts).toContainEqual(expect.stringContaining("most new ideas for one pass (3)"));
        return { tools: Array.from({ length: 5 }, () => tool("idea_list", {})) };
      },
      (req) => {
        // Calls in one step run in parallel; the eleventh is past the limit of 10.
        expect(req.toolResults.filter((r) => r.text.includes("step limit for the ideas pass"))).toHaveLength(1);
        return { text: "Added 3." };
      },
    );
    expect(await pass("2026-12-07T07:10")).toEqual({ ran: true, ok: true, added: 3 });
    // Hidden: nothing in the chat.
    expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
    // Once a day.
    expect(t.app.services.ideasPass.nextDueAt()).toBeUndefined();
    expect(await pass("2026-12-07T15:00")).toEqual({ ran: false, reason: "not_due" });

    const ideas = await list();
    personal = ideas.filter((i) => i.kind === "personal");
    expect(personal).toHaveLength(3);
    // Personal first, newest first, then the catalog.
    expect(ideas.slice(0, 3).map((i) => i.kind)).toEqual(["personal", "personal", "personal"]);
    expect(personal.map((i) => i.title.slice(-1))).toEqual(["3", "2", "1"]);
    expect(personal[1]).toMatchObject({ state: "new", expiresAt: at("2026-12-10T00:00") });
    expect(JSON.stringify(personal)).not.toContain("basis");
  }, 120_000);

  test("the pass waits for the next morning's check-in", async () => {
    expect(await pass("2026-12-08T06:40")).toEqual({ ran: false, reason: "not_due" });
    expect(await checkIn("2026-12-08T07:01")).toMatchObject({ ran: true, morning: true });
    t.fake.enqueue((req) => {
      // It sees what it wrote yesterday.
      expect(req.lastUser).toContain("Live ideas (newest first):");
      expect(req.lastUser).toContain("basis: Space serie-a");
      return { text: "Nothing new." };
    });
    expect(await pass("2026-12-08T07:05")).toEqual({ ran: true, ok: true, added: 0 });
  }, 90_000);

  test("chats never get the idea tools", async () => {
    t.fake.enqueue(
      (req) => {
        expect(toolNames(req).filter((n) => n.includes("idea_"))).toEqual([]);
        return { tools: [tool("idea_add", idea(7))] };
      },
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    expect(textOf(await t.ask(t.mainChatId, "add an idea"))).not.toContain("Added");
    expect((await list()).filter((i) => i.kind === "personal")).toHaveLength(3);
  }, 90_000);

  test("Let's do it: the user's message names the idea; its instructions, minus unticked parts, reach the turn hidden", async () => {
    const target = personal[0]!;
    await expect(t.host.call("ideas.start", { id: target.id, skipParts: [0, 1] })).rejects.toThrow("Keep at least one part");
    await expect(t.host.call("ideas.start", { id: target.id, skipParts: [3] })).rejects.toThrow("No part 3");
    await expect(t.host.call("ideas.start", { id: "idea_nope" })).rejects.toThrow();

    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain(`Let's do it: ${target.title}`);
      expect(req.lastUser).toContain("From Ideas:");
      expect(req.lastUser).toContain("[instr 3]");
      const [doIt, leaveOut] = req.lastUser.split("The user unticked these parts");
      expect(doIt).toContain("- space: Serie A (Orari e canali della settimana)");
      expect(doIt).not.toContain("Promemoria 3");
      expect(leaveOut).toContain("- schedule: Promemoria 3");
      return { text: "On it." };
    });
    const upserted = t.host.waitFor((e) => e.type === "idea.upserted" && e.idea.id === target.id && e.idea.state === "started", 15_000);
    const r = await t.host.call("ideas.start", { id: target.id, skipParts: [1] });
    expect(r.chatId).toBe(t.mainChatId);
    expect(r.idea).toMatchObject({ id: target.id, state: "started", chatId: t.mainChatId, startedAt: now });
    expect(r.message).toMatchObject({ author: "user", ideaId: target.id, chatId: t.mainChatId });
    expect(textOf(r.message)).toBe(`Let's do it: ${target.title}`);
    await upserted;
    await t.host.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.author === "agent" && e.message.id > r.message.id && e.message.status === "complete",
      60_000,
    );
    await t.app.services.turns.idle(t.mainChatId);
    // The chat shows only the user's message, with its idea; the instructions aren't in it.
    const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
    const sent = messages.find((m) => m.id === r.message.id)!;
    expect(sent.ideaId).toBe(target.id);
    expect(JSON.stringify(messages)).not.toContain("[instr 3]");

    // Told once.
    t.fake.enqueue({ text: "Hi." });
    await t.ask(t.mainChatId, "hello");
    expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("From Ideas");

    // A catalog idea: its own instructions, and it keeps its ✓ in the catalog.
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain("Get to know the user");
      return { text: "Tell me about your work." };
    });
    const c = await t.host.call("ideas.start", { id: "catalog:about-me" });
    await t.host.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.author === "agent" && e.message.id > c.message.id && e.message.status === "complete",
      60_000,
    );
    await t.app.services.turns.idle(t.mainChatId);
    expect((await list()).find((i) => i.id === "catalog:about-me")).toMatchObject({ state: "started", kind: "catalog" });
    expect((await list()).find((i) => i.id === target.id)).toMatchObject({ state: "started" });
  }, 120_000);

  test("More like this and Not interested (with a reason, recorded later); the next pass reads them", async () => {
    const [, second, third] = personal;
    expect((await t.host.call("ideas.feedback", { id: second!.id, feedback: "more" })).idea.feedback).toBe("more");
    const { idea: gone } = await t.host.call("ideas.dismiss", { id: third!.id });
    expect(gone).toMatchObject({ state: "dismissed" });
    expect(gone.feedback).toBeUndefined();
    const { idea: why } = await t.host.call("ideas.dismiss", { id: third!.id, reason: "too_specific", text: "Seguo solo l'Inter" });
    expect(why).toMatchObject({ state: "dismissed", feedback: "too_specific", feedbackText: "Seguo solo l'Inter" });
    await t.host.call("ideas.dismiss", { id: "catalog:habit", reason: "not_relevant" });
    const ids = (await list()).map((i) => i.id);
    expect(ids).not.toContain(third!.id);
    expect(ids).not.toContain("catalog:habit");
    expect(ids).toContain(second!.id);
    // Started today: still listed, with its ✓.
    expect(ids).toContain(personal[0]!.id);

    expect(await checkIn("2026-12-09T07:01")).toMatchObject({ ran: true, morning: true });
    // Started yesterday: retired today.
    expect((await list()).map((i) => i.id)).not.toContain(personal[0]!.id);
    expect(t.app.services.ideas.get(personal[0]!.id).state).toBe("retired");
    t.fake.enqueue((req) => {
      expect(req.lastUser).toMatch(new RegExp(`${second!.id} [^\\n]*the user wants more like this`));
      expect(req.lastUser).toMatch(new RegExp(`${third!.id} [^\\n]*not interested: too specific, “Seguo solo l'Inter”`));
      expect(req.lastUser).toMatch(/catalog:habit [^\n]*not interested: not relevant/);
      expect(req.lastUser).toMatch(/catalog:about-me [^\n]*started/);
      return { text: "Nothing new." };
    });
    expect(await pass("2026-12-09T07:05")).toMatchObject({ ran: true, added: 0 });
  }, 90_000);

  test("ideas retire at their expiry and 14 days after they were made; at most 8 live", async () => {
    const second = personal[1]!;
    // 2026-12-10: the second expired at the end of the 9th.
    now = at("2026-12-10T09:00");
    expect((await list()).filter((i) => i.kind === "personal")).toEqual([]);
    await t.host.waitFor((e) => e.type === "idea.deleted" && e.ideaId === second.id, 15_000);
    expect(t.app.services.ideas.get(second.id)).toMatchObject({ state: "retired", feedback: "more" });

    // The cap: 8 live; and 14 days later they're gone.
    const ideas = t.app.services.ideas;
    for (let i = 0; i < MAX_LIVE_PERSONAL; i++) expect(typeof ideas.add(idea(20 + i) as IdeaInput, `test ${i}`)).toBe("object");
    expect(ideas.add(idea(30) as IdeaInput, "test 9")).toContain("already 8 live ideas");
    expect((await list()).filter((i) => i.kind === "personal")).toHaveLength(8);
    now = at("2026-12-24T09:01");
    expect((await list()).filter((i) => i.kind === "personal")).toHaveLength(0);
  }, 60_000);
});

describe("Ideas on the OpenCode engine (one MCP connection for every chat)", () => {
  let api: TestServer;
  beforeAll(async () => {
    api = await startTestServer({ provider: "anthropic", clock: () => now });
  }, 30_000);
  afterAll(async () => {
    await api?.stop();
  }, 30_000);

  test("chats don't get the idea tools; the pass gets them and writes an idea", async () => {
    api.fake.enqueue((req) => {
      expect(toolNames(req).filter((n) => n.includes("idea_"))).toEqual([]);
      return { text: "Hi." };
    });
    await api.ask(api.mainChatId, "hello");

    now = at("2026-12-28T07:01");
    api.fake.enqueue({ text: "Nothing urgent." });
    expect(await api.app.services.checkIn.tick()).toMatchObject({ ran: true, morning: true });
    api.fake.enqueue(
      (req) => {
        // Only the idea tools: none of OpenCode's own (read, edit, webfetch, skill…), which the pass refuses.
        expect(toolNames(req).sort()).toEqual(["krewbot_idea_add", "krewbot_idea_list", "krewbot_idea_retire"]);
        return { tools: [{ name: "krewbot_idea_add", input: idea(50) }] };
      },
      (req) => {
        expect(req.toolResults[0]!.text).toContain("Added idea_");
        return { text: "Added 1." };
      },
    );
    now = at("2026-12-28T07:05");
    expect(await api.app.services.ideasPass.tick()).toEqual({ ran: true, ok: true, added: 1 });
    expect((await api.host.call("ideas.list", {})).ideas[0]).toMatchObject({ kind: "personal", title: idea(50).title });
  }, 120_000);
});

test("subscriptions are looked for in the sellers' languages too", () => {
  const { instructions } = CATALOG.find((c) => c.slug === "subscriptions")!;
  expect(instructions).toMatch(/newest 50 mails .*which languages/);
  expect(instructions).toContain("name the languages you searched in");
  expect(instructions).toContain("one search of its own for every other language you saw");
});
