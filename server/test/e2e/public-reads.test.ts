import { until } from "../support/wait.ts";
import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";

for (const provider of ["anthropic", "claude-subscription"] as const) {
  const api = provider === "anthropic";
  test(
    (api ? "OpenCode" : "Claude Code") + " checks public follow-ups and private queries at dispatch",
    async () => {
      const t = await startTestServer({ provider, allowBrowser: true });
      const hits: string[] = [];
      const site = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          hits.push(new URL(req.url).pathname);
          return new Response("OK");
        },
      });
      const base = "http://127.0.0.1:" + site.port;
      const wiki = "/article?action=parse&page=Airbnb&prop=wikitext&format=json&section=0";
      const archive = "/archive?url=stripe.com&timestamp=20100601";
      const search = { name: api ? "krewbot_web_search" : "WebSearch", input: { query: "YC startups" } };
      const shell = (command: string) => ({ name: api ? "bash" : "Bash", input: { command, description: "Read research sources" } });
      const read = (path: string) => shell('curl -s "' + base + path + '"');
      const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;
      async function run(tools: { name: string; input: Record<string, unknown> }[]) {
        hits.length = 0;
        const before = new Set((await pending()).map((a) => a.id));
        t.fake.reset();
        t.fake.searchResults = () => [
          { title: "Companies: Lumina and Orbit", url: "https://directory.invalid/companies" },
          { title: "Headphones", url: "https://store.invalid/headphones-4/" },
          { title: "Airbnb", url: "https://airbnb.com/" },
          { title: "Stripe", url: "https://www.stripe.com/" },
          { title: "Example", url: "https://reference.invalid/wiki/Example,_Inc." },
          { title: "Segment - Encyclopedia", url: "https://reference.invalid/wiki/Segment" },
        ];
        t.fake.enqueue(...tools.map((tool) => ({ tools: [tool] })), { text: "Done." });
        await t.ask(t.mainChatId, "Research YC startups");
        return (await pending()).filter((a) => !before.has(a.id));
      }
      try {
        const topic = wiki.replace("Airbnb", "Lumina");
        expect(await run([search, read(topic), read("/find?q=Headphones+4")])).toHaveLength(0);
        expect(hits).toEqual(["/article", "/find"]);
        for (const unknown of [topic, archive.replace("stripe.com", "lumina.com"), "/find?q=Headphones+5"]) {
          expect(await run([...(unknown === topic ? [] : [search]), read(unknown)])).toHaveLength(1);
          expect(hits).toEqual([]);
        }
        const cards = await run([search, read(wiki), read(archive)]);
        expect({ hits, cards: cards.map((a) => a.kind) }).toEqual({ hits: ["/article", "/archive"], cards: [] });
        const article = "/article?action=query&titles=Segment&prop=extracts&format=json&formatversion=2";
        expect(await run([search, read(article), read(archive.replace("stripe.com", "www.stripe.com"))])).toHaveLength(0);
        expect(hits).toEqual(["/article", "/archive"]);
        expect(await run([search, read(wiki.replace("Airbnb", "Example,_Inc.")), read(archive + "120000")])).toHaveLength(0);
        expect(hits).toEqual(["/article", "/archive"]);
        const loop = (names: string) =>
          shell(`for s in ${names}; do echo "== $s"; curl -sL "${base}/archive?url=$s.com&timestamp=20100601" | head -c 400; echo; done`);
        expect(await run([search, loop("stripe airbnb")])).toHaveLength(0);
        expect(hits).toEqual(["/archive", "/archive"]);
        expect(await run([search, loop("stripe unknown")])).toHaveLength(1);
        expect(hits).toEqual([]);
        for (const first of [[], [search]]) {
          const privateCards = await run([...first, read("/lookup?q=passport%20AB1234567" + first.length)]);
          expect(hits).toEqual([]);
          expect(privateCards).toHaveLength(1);
          expect(privateCards[0]?.kind).toBe("private-search");
          expect(privateCards[0]?.action).not.toContain("AB1234567");
          expect(privateCards[0]?.offersAlways).not.toBe(true);
        }
        expect(await run([read("/source"), read(wiki)])).toHaveLength(1);
        expect(hits).toEqual(["/source"]);
        expect(await run([search, read(wiki + "&extra=unrelated")])).toHaveLength(1);
        expect(hits).toEqual([]);
        const fetchTool = (url: string) =>
          api ? { name: "webfetch", input: { url, format: "text" } } : { name: "WebFetch", input: { url, prompt: "Read" } };
        for (const query of ["date=20100230", "id=20100601", "address=12%20Main%20St"]) {
          const cards = await run([fetchTool("https://research.invalid/?" + query)]);
          expect(cards[0]?.kind).toBe("private-search");
          expect(cards[0]?.action).not.toContain("Main St");
        }
        const browserTool = (name: string, input: Record<string, unknown>) => ({
          name: (api ? "krewbot_" : "mcp__krewbot__") + name,
          input,
        });
        const personal = base + "/personal?q=passport%20AB1234567";
        const open = (url: string) => browserTool("browser_open", { url });
        expect((await run([open(personal)]))[0]?.kind).toBe("private-search");
        expect(hits).not.toContain("/personal");
        const nav = browserTool("browser_navigate", { browser: "b1", url: personal });
        expect((await run([open(base + archive), nav]))[0]?.kind).toBe("private-search");
        expect(hits).toContain("/archive");
        expect(hits).not.toContain("/personal");
        hits.length = 0;
        t.fake.fallback = () => ({ text: "Understood." });
        t.fake.enqueueWorker({ tools: [search] }, { tools: [read(wiki)] }, { tools: [loop("stripe airbnb")] }, { text: "Researched." });
        const task = { description: "Research", prompt: "Research YC startups" };
        t.fake.enqueue(
          {
            tools: [
              api
                ? { name: "subagent", input: { ...task, agent: "worker" } }
                : { name: "Agent", input: { ...task, subagent_type: "worker", run_in_background: true } },
            ],
          },
          { text: "Working." },
        );
        await t.ask(t.mainChatId, "Research YC startups");
        await until("research worker to settle", () => t.app.services.chats.workers().some((w) => w.endedAt || w.question), 15000);
        expect(hits.filter((p) => p !== "/favicon.ico")).toEqual(["/article", "/archive", "/archive"]);
      } finally {
        site.stop(true);
        await t.stop();
      }
    },
    60000,
  );
}
