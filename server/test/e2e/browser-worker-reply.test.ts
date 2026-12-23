import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const provider of ["anthropic", "claude-subscription"] as const)
  test(`${provider} lets the parent resume a page a worker showed`, async () => {
    const oc = provider === "anthropic";
    const t = await startTestServer({ provider, allowBrowser: true, chatsBrowse: false });
    const site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("<h1>Test package</h1>", { headers: { "Content-Type": "text/html" } }),
    });
    try {
      const tool = (name: string, input: Record<string, string>) => ({ name: (oc ? "krewbot_" : "mcp__krewbot__") + name, input });
      const parent = t.mainChatId;
      let id = "",
        note = "",
        result = "";
      t.fake.fallback = () => ({ text: "Understood." });
      t.fake.enqueueWorker(
        { tools: [tool("browser_open", { url: "http://127.0.0.1:" + site.port })] },
        (req) => {
          id = /browser (b\d+)/.exec(req.toolResults.at(-1)!.text)![1]!;
          return { tools: [tool("browser_show_user", { browser: id, reason: "Please review" })] };
        },
        { text: "Please review." },
      );
      t.fake.enqueue(
        {
          tools: [
            oc
              ? { name: "subagent", input: { description: "Package", prompt: "Review package", agent: "worker" } }
              : {
                  name: "Agent",
                  input: { description: "Package", prompt: "Review package", subagent_type: "worker", run_in_background: true },
                },
          ],
        },
        { text: "Working." },
      );
      await t.ask(parent, "Review package");
      await until("page passed to parent", () => t.app.services.browsers.get(id)?.chatId === parent, 30000);
      await t.app.services.turns.idle(parent);
      const reply = "Read the page to me please";
      // Worker completion notifications may arrive before the person's message.
      t.fake.fallback = (req) => {
        if (!note && req.lastUser.includes(reply)) {
          note = req.lastUser;
          return { tools: [tool("browser_snapshot", { browser: id })] };
        }
        if (note && req.toolResults.at(-1)?.text.includes("Test package")) result = req.toolResults.at(-1)!.text;
        return { text: "Done" };
      };
      await t.ask(parent, reply);
      await until("parent read the page", () => result !== "", 15000);
      expect(note).toContain("Browser " + id + " is still open");
      expect(result).toContain("Test package");
    } finally {
      await t.stop();
      site.stop(true);
    }
  }, 60000);
