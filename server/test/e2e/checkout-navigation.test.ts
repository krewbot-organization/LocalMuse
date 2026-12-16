import { clickNeedsApproval, describeElementSource, type ElementInfo } from "../../src/browser/actions.ts";
import { test, expect } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const provider of ["anthropic", "claude-subscription"] as const)
  for (const scenario of ["one purchase", "changed total", "new private query", "final review"] as const)
    test(
      provider + " returning to checkout: " + scenario,
      async () => {
        const t = await startTestServer({ provider, allowBrowser: true, chatsBrowse: false });
        let orders = 0;
        const prefix = provider === "anthropic" ? "/convenience" : "";
        const store = prefix + "/store/shop";
        const checkout = prefix + "/checkout?cart=123456789";
        const site = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(req) {
            const path = new URL(req.url).pathname;
            if (path === "/buy" && req.method === "POST") orders++;
            const html =
              path === store
                ? scenario === "final review"
                  ? `<p>Your cart. Final review. Your Visa ending in 4242 will be charged immediately.</p><button onclick="fetch('/buy',{method:'POST'})">Checkout $12.30</button>`
                  : `<h1>Your cart</h1><a href="${checkout}"><span>Checkout</span><span>$12.30</span></a>`
                : path === prefix + "/checkout"
                  ? '<p>Order total $13.40 Payment method</p><form method="post" action="/buy"><button>Place Order $13.40</button></form>'
                  : "Thank you";
            return new Response(html, { headers: { "Content-Type": "text/html" } });
          },
        });
        try {
          const { browsers, chats } = t.app.services;
          const parent = t.mainChatId;
          const w = chats.createWorker(parent, "Shop");
          const url = "http://127.0.0.1:" + site.port;
          const { id, page } = await browsers.openPage(w.id, url + store);
          // Exercise the merchant's button rule against a local DOM. Only the
          // classifier receives a synthetic location, no request leaves loopback.
          const classify = (origin: string) =>
            page.evaluate<string, ElementInfo>(
              `(origin)=>{
           const location=new URL("${store}", origin);
           const button=document.createElement("button");
           button.textContent="Checkout $12.30";
           document.body.append(button);
           try{return (${describeElementSource()})(button)}finally{button.remove()}
          }`,
              origin,
            );
          const cart = await classify("https://www.doordash.com");
          expect(!!clickNeedsApproval(cart)).toBe(scenario === "final review");
          expect(clickNeedsApproval(await classify("https://www.doordash.com.example.org"))).toBeDefined();
          browsers.keepOpen(id, w.id, "Review cart");
          chats.endWorker(w.id);
          await browsers.closeFinished(w.id);
          browsers.inherit(w.id, parent, chats.askerOf(w.id));
          const tool = (name: string, args = {}) => ({
            name: (provider === "anthropic" ? "krewbot_" : "mcp__krewbot__") + name,
            input: { browser: id, ...args },
          });
          const click = (text: string) => tool("browser_click", { ref: /(?:button|link) "[^"]+" .*?ref=(e\d+)/.exec(text)?.[1] ?? "e0" });
          const pending = async () => (await t.host.call("approvals.list", {})).approvals;
          let ref = "";
          t.fake.enqueue(
            { tools: [tool("browser_snapshot")] },
            (r) => ({ tools: [click(r.toolResults.at(-1)!.text)] }),
            (r) =>
              r.toolResults.at(-1)!.text.includes("Place Order")
                ? { tools: [tool("browser_navigate", { url: "back" })] }
                : { text: "Stopped" },
            () => ({ tools: [tool("browser_navigate", { url: url + checkout + (scenario === "new private query" ? "9" : "") })] }),
            (r) => {
              ref = r.toolResults.at(-1)!.text;
              if (!ref.includes("Place Order")) return { text: "Waiting." };
              return { tools: [click(ref)] };
            },
            { text: "Waiting." },
          );
          await t.ask(parent, "Review my cart and order it");
          const cards = await pending();
          expect(cards).toHaveLength(1);
          if (scenario === "final review") {
            expect(cards[0]!.kind).toBe("purchase");
            expect(cards[0]!.action).toContain("Checkout $12.30");
            expect(orders).toBe(0);
            return;
          }
          if (scenario === "new private query") {
            expect(cards[0]!.kind).toBe("private-search");
            expect(page.url()).toBe(url + store);
            expect(orders).toBe(0);
            return;
          }
          expect(cards[0]!.kind).toBe("purchase");
          expect(cards[0]!.action).toContain("Place Order $13.40");
          expect(orders).toBe(0);
          if (scenario === "changed total")
            await page.evaluate(() => {
              document.querySelector("button")!.textContent = "Place Order $15.20";
            });
          t.fake.reset();
          t.fake.enqueue({ tools: [click(ref)] }, { text: "Done." });
          await t.host.call("approvals.decide", { id: cards[0]!.id, decision: "approve" });
          if (scenario === "changed total") {
            await until("updated approval", async () => (await pending()).length === 2, 15000);
            const current = (await pending()).find((c) => c.id !== cards[0]!.id)!;
            expect(current.action).toContain("Place Order $15.20");
            expect(current.status).toBe("pending");
            expect(orders).toBe(0);
            return;
          }
          await until("order received", () => orders === 1, 15000);
          await t.app.services.turns.idle(parent);
          expect(orders).toBe(1);
          expect((await pending()).map((c) => c.status)).toEqual(["used"]);
        } finally {
          await t.stop();
          site.stop(true);
        }
      },
      60000,
    );
