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
        const checkout = (prefix ? "/consumer" : "") + "/checkout?cart=123456789";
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
                : path === checkout.split("?")[0]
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
          // A priced button on a store page can still commit an order.
          const classify = (context: string) =>
            page.evaluate<string, ElementInfo>(
              `(context)=>{
                const section=document.createElement("section");
                section.textContent=context;
                const button=document.createElement("button");
                button.textContent="Checkout $12.30";
                section.append(button);
                document.body.append(section);
                try{return (${describeElementSource()})(button)}finally{section.remove()}
              }`,
              context,
            );
          for (const text of ["Your cart", "Confirm purchase", "By clicking Checkout, you agree to pay $12.30"]) {
            expect(clickNeedsApproval(await classify(text))).toBeDefined();
          }
          // A client-side cart link can have a link role without an anchor.
          // Only the classifier receives this synthetic location.
          const cartLink = (origin: string, context: string, path = store) =>
            page.evaluate<{ origin: string; context: string; path: string }, ElementInfo>(
              `({origin,context,path})=>{
                const location=new URL(path,origin);
                const row=document.createElement("section");
                row.textContent=context;
                const link=document.createElement("span");
                link.setAttribute("role","link");
                link.textContent="Checkout $12.30";
                row.append(link);
                document.body.append(row);
                try{return (${describeElementSource()})(link)}finally{row.remove()}
              }`,
              { origin, context, path },
            );
          const host = "https://www.doordash.com";
          expect(!!clickNeedsApproval(await cartLink(host, "Your cart"))).toBe(scenario === "final review");
          expect(!!clickNeedsApproval(await cartLink(host, "Your cart", "/home"))).toBe(scenario === "final review");
          expect(clickNeedsApproval(await cartLink(host, "Your cart", "/consumer/checkout/"))).toBeDefined();
          expect(clickNeedsApproval(await cartLink(host, "Confirm purchase"))).toBeDefined();
          expect(clickNeedsApproval(await cartLink(host + ".example.org", "Your cart"))).toBeDefined();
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
