// Web search and the daily news pass (feed-design.md, approved changes) end to end: real servers on both
// engines; the model (and Anthropic's server-side search) is the scripted fake, Tavily a tiny fake.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-09T06:30");

const RESULTS = [
  { title: "Figure ships humanoids to a second carmaker", url: "https://www.example-news.com/robotics/figure?utm_source=feed#top" },
  { title: "New gripper benchmark", url: "https://robots.example.org/gripper-benchmark/" },
];
/** A skill of the person's own, whose description comes with every chat. */
const addSkill = (s: TestServer) => {
  const dir = join(s.dirs.userDir, "skills", "kazoo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: kazoo\ndescription: Plans the kazoo evenings\n---\nPlan them.\n");
  s.app.services.skills.sync();
};

const tavily = {
  calls: [] as Array<{ auth: string; query: string }>,
  server: Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { query: string };
      tavily.calls.push({ auth: req.headers.get("authorization") ?? "", query: body.query });
      return Response.json({ results: [{ title: "Tavily result", url: "https://tavily-found.example.com/a", content: "Some text" }] });
    },
  }),
};

// The Claude subscription (Claude engine): Claude Code's own WebSearch (approved 2026-11-08).
let t: TestServer;
// An API key (OpenCode engine): KrewBot's web_search tool; Tavily first once its key is saved.
let api: TestServer;
beforeAll(async () => {
  [t, api] = await Promise.all([
    startTestServer({ clock: () => now }),
    startTestServer({ provider: "anthropic", tavilyUrl: `http://127.0.0.1:${tavily.server.port}` }),
  ]);
}, 30_000);
afterAll(async () => {
  await Promise.all([t?.stop(), api?.stop()]);
  tavily.server.stop(true);
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  api.fake.reset();
  tavily.calls.length = 0;
});

const search = (query: string) => ({ name: "WebSearch", input: { query } });
const post = (title: string, url: string) => ({
  name: "mcp__krewbot__feed_post",
  input: { title, body: `${title}.`, sourceRef: `web:${url}` },
});

describe("web search with a Claude subscription", () => {
  test("Claude Code's built-in WebSearch, through the key proxy; our web_search isn't offered", async () => {
    expect((await t.host.call("server.info", {})).webSearch).toEqual({ service: "Anthropic web search", tavilyKey: false });
    t.fake.searchResults = () => RESULTS;
    t.fake.enqueue(
      (req) => {
        const names = req.body.tools.map((x: { name: string }) => x.name);
        expect(names).toContain("WebSearch");
        expect(names).not.toContain("mcp__krewbot__web_search");
        return { tools: [search("humanoid robots news")] };
      },
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    const reply = await t.ask(t.mainChatId, "any robot news?");
    expect(textOf(reply)).toContain('Web search results for query: "humanoid robots news"');
    expect(textOf(reply)).toContain("https://www.example-news.com/robotics/figure?utm_source=feed#top");
    expect(reply.parts.find((p) => p.type === "tool")).toMatchObject({
      name: "Search the web",
      summary: "humanoid robots news",
      status: "done",
    });
    // Claude Code made the search itself, with the real token swapped in by the proxy.
    expect(t.fake.searches).toHaveLength(1);
    expect(t.fake.searches[0]!.query).toBe("humanoid robots news");
    expect(t.fake.searches[0]!.headers.authorization).toBe(`Bearer ${REAL_TOKEN}`);
  }, 60_000);

  test("a chat can post a page its search found to the Feed; the link, site and query come from the search", async () => {
    t.fake.searchResults = () => RESULTS;
    t.fake.enqueue(
      { tools: [search("gripper benchmark")] },
      {
        tools: [post("Gripper benchmark out", "robots.example.org/gripper-benchmark"), post("Made up", "https://nowhere.example.com/x")],
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n---\n") }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "post it"));
    expect(reply).toContain('Posted "Gripper benchmark out"');
    expect(reply).toContain("Web posts must be about a page from your own web search results in this run");
    const { posts } = await t.host.call("feed.list", {});
    expect(posts.find((p) => p.title === "Gripper benchmark out")).toMatchObject({
      sourceType: "web",
      sourceRef: "web:robots.example.org/gripper-benchmark",
      sourceUrl: "https://robots.example.org/gripper-benchmark/",
      sourceLabel: "robots.example.org",
      searchQuery: "gripper benchmark",
    });
    // Another turn can't cite this turn's results.
    t.fake.enqueue({ tools: [post("Again", "https://www.example-news.com/robotics/figure")] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "post the other one"))).toContain("must be about a page from your own web search results");
  }, 60_000);
});

describe("web search with an API key", () => {
  const apiSearch = (query: string) => ({ name: "krewbot_web_search", input: { query } });

  test("KrewBot's web_search: the provider's built-in search through the key proxy, on the fast model", async () => {
    expect((await api.host.call("server.info", {})).webSearch).toEqual({ service: "Anthropic web search", tavilyKey: false });
    api.fake.searchResults = () => RESULTS;
    api.fake.enqueue({ tools: [apiSearch("humanoid robots news")] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = textOf(await api.ask(api.mainChatId, "any robot news?"));
    expect(reply).toContain("Searched with Anthropic web search for “humanoid robots news”.");
    expect(reply).toContain(
      "1. Figure ships humanoids to a second carmaker (1 day ago)\n   https://www.example-news.com/robotics/figure?utm_source=feed#top",
    );
    expect(reply).toContain("Found 2 results.");
    expect(api.fake.searches).toHaveLength(1);
    expect(api.fake.searches[0]!.query).toBe("humanoid robots news");
    expect(api.fake.searches[0]!.headers["x-api-key"]).toBe(REAL_TOKEN);
  }, 60_000);

  test("Tavily: first once its key is saved", async () => {
    api.fake.searchResults = () => {
      throw new Error("down");
    };
    api.fake.enqueue({ tools: [apiSearch("q1")] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await api.ask(api.mainChatId, "search"))).toContain("Search failed (500)");

    const { info } = await api.host.call("settings.setSearchKey", { service: "tavily", key: "tvly-test-key-123" });
    expect(info.webSearch).toEqual({ service: "Tavily", tavilyKey: true });
    api.fake.enqueue({ tools: [apiSearch("q2")] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await api.ask(api.mainChatId, "search again"))).toContain(
      "Searched with Tavily for “q2”.\n1. Tavily result\n   https://tavily-found.example.com/a\n   Some text",
    );
    expect(tavily.calls).toEqual([{ auth: "Bearer tvly-test-key-123", query: "q2" }]);

    expect((await api.host.call("settings.setSearchKey", { service: "tavily" })).info.webSearch.tavilyKey).toBe(false);
  }, 60_000);
});

describe("daily news pass", () => {
  const news = (local: string) => {
    now = at(local);
    return t.app.services.newsPass.tick();
  };
  const checkIn = (local: string) => {
    now = at(local);
    return t.app.services.checkIn.tick();
  };

  test("waits for the morning check-in (which can't search the web) and for Feed interests in MEMORY.md", async () => {
    expect(await news("2026-11-09T06:45")).toEqual({ ran: false, reason: "not_due" });
    // Email content must never reach a search query: the check-in has no web search.
    // Nor anything else that sends what it read elsewhere: the browser, the Mac's tools.
    t.fake.enqueue(
      {
        tools: [
          search("whatever the email said"),
          { name: "mcp__krewbot__browser_open", input: { url: "https://example.com/?q=email" } },
          { name: "mcp__krewbot__mac_clipboard_write", input: { text: "email" } },
        ],
      },
      (req) => {
        // Each is refused: by KrewBot's hook, or (Claude Code 2.x, 2026-11) not offered at all, in any order.
        const texts = req.toolResults.map((r) => r.text);
        expect(texts).toHaveLength(3);
        expect(texts.some((x) => x.includes("WebSearch") && x.includes("Not available in the background check-in"))).toBe(true);
        for (const name of ["browser_open", "mac_clipboard_write"])
          expect(
            texts.some(
              (x) =>
                x.includes(`${name} isn't available in the background check-in`) ||
                x.includes(`No such tool available: mcp__krewbot__${name}`),
            ),
          ).toBe(true);
        return { text: "Nothing urgent." };
      },
    );
    expect(await checkIn("2026-11-09T07:01")).toMatchObject({ ran: true, morning: true, ok: true });
    expect(t.fake.searches).toHaveLength(0);
    // MEMORY.md has no Feed interests yet: skipped, and the log says why, once a day (the reason only).
    const logged: string[] = [];
    const level = process.env.KREWBOT_LOG;
    process.env.KREWBOT_LOG = "info";
    const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => void logged.push(a.join(" ")));
    try {
      expect(await news("2026-11-09T07:02")).toEqual({ ran: false, reason: "no_interests" });
      expect(await news("2026-11-09T07:03")).toEqual({ ran: false, reason: "no_interests" });
    } finally {
      spy.mockRestore();
      if (level === undefined) delete process.env.KREWBOT_LOG;
      else process.env.KREWBOT_LOG = level;
    }
    expect(logged.filter((l) => l.includes("[news] news pass skipped"))).toEqual([expect.stringContaining('{"reason":"no_interests"}')]);
    expect(t.fake.mainRequests).toHaveLength(2);
  }, 60_000);

  test("searches the interests, posts what it found, within its limits and tools; once a day", async () => {
    await t.app.services.memory.set(
      "# MEMORY.md\n\n- Works on robot hands\n\n## Feed\n- humanoid robots\n- grippers\n- Skip:\n  - crypto\n### Tone\n- short and dry\n\n## Home\n- Lives in Quillhaven\n",
    );
    writeFileSync(join(t.app.services.wiki.dir, "USER.md"), "# USER.md\n- Called Zebedee\n");
    writeFileSync(join(t.app.services.wiki.dir, "NOW.md"), "# NOW.md\n- Waiting for the xylophone\n");
    addSkill(t);
    // Posts from a mail, one marked "less like this", and one a chat made: none is the news run's own.
    const add = (id: string, title: string, feedback: string | null, type = "gmail", pass = "check-in") =>
      t.app.services.db
        .query(
          "INSERT INTO feed_posts (id, title, body, source_type, source_ref, pass_id, feedback, created_at, updated_at) VALUES (?, ?, 'b', ?, ?, ?, ?, ?, ?)",
        )
        .run(id, title, type, `${type}:${id}`, pass, feedback, now, now);
    add("mail-post", "Zumba class moved", null);
    add("mail-post-2", "Ukulele lesson paid", "less");
    add("robots.example.org/old", "Old robot arm recalled", "less", "web", "news 2026-11-08");
    // A page that's on the To-do list, under a name the person gave it.
    t.app.services.tracking.track(t.mainChatId, {
      title: "Surprise for Oriane",
      status: "s",
      sourceRef: "web:robots.example.org/gripper-benchmark",
    });
    t.fake.searchResults = () => RESULTS;
    t.fake.enqueue(
      (req) => {
        expect(req.body.model).toBe("claude-haiku-5-5");
        expect(req.lastUser).toContain("[KrewBot news pass]");
        expect(req.lastUser).toContain(
          "as they're written down:\n- humanoid robots\n- grippers\n- Skip:\n  - crypto\n### Tone\n- short and dry\n",
        );
        // Only what it needs, anywhere in the request: nothing else from memory, no other posts, no skills, no To-do
        // list, no place, and only its own tools.
        expect((req.body.tools as { name: string }[]).map((x) => x.name).sort()).toEqual([
          "DeferredToolPlaceholder", // Claude Code's own, for tools it lists later: there are none
          "WebSearch",
          "mcp__krewbot__feed_post",
          "mcp__krewbot__feed_remove",
        ]);
        const sent = JSON.stringify(req.body);
        for (const other of [
          "robot hands",
          "Quillhaven",
          "Zebedee",
          "xylophone",
          "Zumba",
          "Ukulele",
          "You're not a chatbot",
          "kazoo",
          "Oriane",
          "Gripper benchmark out",
        ])
          expect(sent).not.toContain(other);
        expect(req.lastUser).not.toContain(`(${tz})`);
        expect(req.lastUser).toContain("“Old robot arm recalled” [web:robots.example.org/old]");
        return { tools: [search("humanoid robots")] };
      },
      {
        tools: [
          post("Figure ships to a second carmaker", "https://example-news.com/robotics/figure"),
          { name: "Read", input: { file_path: "/etc/hosts" } },
          { name: "WebFetch", input: { url: "https://example-news.com/robotics/figure", prompt: "summary" } },
          { name: "mcp__krewbot__mail_search", input: { query: "bank" } },
          { name: "mcp__krewbot__feed_list", input: {} },
          post("New gripper benchmark", "https://robots.example.org/gripper-benchmark"),
          { name: "mcp__krewbot__feed_post", input: { title: "T", body: "b", sourceRef: "gmail:123" } },
        ],
      },
      (req) => {
        const texts = req.toolResults.map((r) => r.text);
        const of = (part: string) => texts.filter((x) => x.includes(part)).length;
        expect(of('Posted "Figure ships to a second carmaker"')).toBe(1);
        expect(of("No such tool available") + of("Not available in the news pass")).toBe(4);
        expect(of("The user has this page already: don't post it.")).toBe(1);
        expect(of("News comes from web:<url>")).toBe(1);
        expect(texts.join("\n")).not.toContain("Oriane");
        return { tools: ["robot arms", "robot hands", "humanoid pilots", "warehouse robots", "one too many"].map(search) };
      },
      (req) => {
        expect(req.toolResults.filter((r) => r.text.startsWith("Web search results for query"))).toHaveLength(4);
        expect(req.toolResults.filter((r) => r.text.includes("That's all the searches for this run (5)"))).toHaveLength(1);
        return { text: "Posted 1." };
      },
    );
    const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
    expect(await news("2026-11-09T09:00")).toEqual({ ran: true, ok: true, posts: 1 });
    expect(t.fake.searches).toHaveLength(5);
    const figure = (await t.host.call("feed.list", {})).posts.find((p) => p.title === "Figure ships to a second carmaker");
    expect(figure).toMatchObject({
      sourceRef: "web:example-news.com/robotics/figure",
      sourceLabel: "example-news.com",
      searchQuery: "humanoid robots",
    });
    // Hidden: nothing in the chat.
    expect((await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);
    // Once a day.
    expect(await news("2026-11-09T15:00")).toEqual({ ran: false, reason: "not_due" });
  }, 60_000);

  test("at most 5 new web posts a day; a step limit ends a runaway pass", async () => {
    t.fake.enqueue({ text: "Nothing urgent." });
    expect(await checkIn("2026-11-10T07:01")).toMatchObject({ ran: true, morning: true });
    const many = Array.from({ length: 8 }, (_, i) => ({ title: `Story ${i}`, url: `https://news${i}.example.com/s` }));
    t.fake.searchResults = () => many;
    t.fake.enqueue(
      { tools: [search("humanoid robots")] },
      { tools: many.slice(0, 4).map((r) => post(r.title, r.url)) },
      // Yesterday's post doesn't count, though it's under 24 hours old: one more fits (the run's own limit is five too).
      { tools: many.slice(4, 8).map((r) => post(r.title, r.url)) },
      (req) => {
        const refused = req.toolResults.filter((r) => r.text.includes("the most posts for one pass (5)"));
        expect(refused).toHaveLength(3);
        return {
          tools: Array.from({ length: 6 }, (_, i) => ({ name: "mcp__krewbot__feed_remove", input: { id: `none-${i}`, reason: "old" } })),
        };
      },
      (req) => {
        // Calls in one step run in parallel; one of the six is past the limit.
        expect(req.toolResults.filter((r) => r.text.includes("step limit for the news pass"))).toHaveLength(1);
        return { text: "Done." };
      },
    );
    expect(await news("2026-11-10T07:30")).toMatchObject({ ran: true, ok: true });
    const web = (await t.host.call("feed.list", {})).posts.filter((p) => p.sourceType === "web" && p.createdAt >= at("2026-11-10T00:00"));
    expect(web.length).toBe(5);
  }, 60_000);
});

test("with an API key the news run gets the same: its own tools, no skills", async () => {
  addSkill(api);
  const s = api.app.services;
  await api.host.call("settings.setCheckIn", { enabled: true, startHour: 0, endHour: 24, everyHours: 12 });
  kvSet(s.db, "checkIn.lastDay", new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(Date.now()));
  await s.memory.set("# MEMORY.md\n\n- Works on robot hands\n\n## Feed\n- humanoid robots\n");
  api.fake.enqueue((req) => {
    const sent = JSON.stringify(req.body);
    expect(sent).toContain("- humanoid robots");
    for (const other of ["robot hands", "kazoo", "available_skills"]) expect(sent).not.toContain(other);
    expect((req.body.tools as { name: string }[]).map((x) => x.name).sort()).toEqual([
      "krewbot_feed_post",
      "krewbot_feed_remove",
      "krewbot_web_search",
    ]);
    return { text: "Nothing new." };
  });
  expect(await s.newsPass.tick()).toEqual({ ran: true, ok: true, posts: 0 });
}, 60_000);

for (const engine of ["Claude Code", "OpenCode"] as const) {
  test(
    engine + " asks before a sensitive search without echoing the value on the card",
    async () => {
      const s = engine === "Claude Code" ? t : api;
      const query = "look up passport AB1234567";
      s.fake.enqueue({ tools: [engine === "Claude Code" ? search(query) : { name: "krewbot_web_search", input: { query } }] }, () => ({
        text: "Waiting.",
      }));
      await s.ask(s.mainChatId, "Check that private ID");
      const cards = (await s.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.kind === "private-search");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.action).not.toContain("AB1234567");
      expect(cards[0]!.offersAlways).not.toBe(true);
      expect(s.fake.searches.some((r) => r.query === query)).toBe(false);
    },
    30000,
  );
}

test("a passport topic and a year are public research on both engines", async () => {
  const query = "passport renewal 2026";
  for (const s of [t, api]) {
    s.fake.enqueue({ tools: [s === t ? search(query) : { name: "krewbot_web_search", input: { query } }] }, () => ({ text: "Done." }));
    await s.ask(s.mainChatId, "Search for " + query);
    expect(s.fake.searches.some((r) => r.query === query) || (s === api && tavily.calls.length > 0)).toBe(true);
  }
}, 30000);
