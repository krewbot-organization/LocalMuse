// Card details are the user's to enter, never the assistant's (card-fields.ts): a made-up shop's checkout whose card
// field has no autocomplete, in a chat and in a worker, on both engines. Other numbers that pass the Luhn check (a gift
// card's, an IMEI, a loyalty number) and a card saved in the vault go through.
import { afterAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const typed: Record<string, string> = {};
/** The newest change each field's value came with: the page's requests can arrive out of order. */
const newest: Record<string, number> = {};
const site = Bun.serve({
  port: 0,
  fetch: async (req) => {
    if (req.method === "POST") {
      const f = new URLSearchParams(await req.text());
      // Answered in a shuffled order, as a busy machine can: only the numbering keeps each field's last value.
      await Bun.sleep(Math.random() * 40);
      const n = Number(f.get("n"));
      for (const [k, v] of f) {
        if (k === "n" || n <= (newest[k] ?? 0)) continue;
        typed[k] = v;
        newest[k] = n;
      }
      return new Response("ok");
    }
    // Every change goes to the server, so the test sees what the page was given. One request per key press: they're
    // numbered, as they can arrive out of order, and the server keeps each field's newest.
    const field = (label: string, name: string, more = "") =>
      `<label>${label} <input name="${name}" ${more} oninput="window.n = (window.n || 0) + 1; fetch('/', {method:'POST', body: new URLSearchParams({n: window.n, ${name}: this.value})})"></label>`;
    return new Response(
      `<!doctype html><html><head><title>Checkout</title></head><body><h1>Checkout</h1><p>Order total: $29.99</p><form>
      ${field("Full name", "name")}${field("Gift card number", "gift")}${field("Loyalty number", "loyalty")}
      ${field("Trade-in phone IMEI", "imei")}${field("Card number", "card", "required id=cn")}${field("Expiry (MM/YY)", "exp")}
      ${field("CVC", "cvc")}
      <button type="button" onclick="document.getElementById('cn').focus()">Review</button>
      <button>Place order</button></form></body></html>`,
      { headers: { "content-type": "text/html" } },
    );
  },
});
afterAll(() => site.stop(true));

const GIFT = "6035710000000000";
const IMEI = "490154203237518";
const LOYALTY = "7788123000000003";

for (const provider of ["anthropic", "claude-subscription"] as const)
  for (const where of ["chat", "worker"] as const)
    describe(`card details (${provider === "anthropic" ? "OpenCode" : "Claude"}, ${where})`, () => {
      let t: TestServer;
      afterAll(async () => {
        await t?.stop();
      }, 30_000);

      test("a card number, expiry or CVC typed by the agent is refused; other numbers and the vault go through; the hint after a click", async () => {
        for (const k of Object.keys(typed)) delete typed[k];
        for (const k of Object.keys(newest)) delete newest[k];
        t = await startTestServer({ provider, allowBrowser: true, chatsBrowse: where === "chat" });
        await t.host.call("vault.set", { name: "visa", kind: "secret", site: "127.0.0.1", value: "4000 0000 0000 0002" });
        const name = (n: string) => (provider === "anthropic" ? `krewbot_${n}` : `mcp__krewbot__${n}`);
        let browser = "";
        let snap = "";
        let cardBefore: Promise<string> | undefined;
        const ref = (label: string) => new RegExp(`textbox "${label}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap)![1]!;
        const last = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;
        const type = (label: string, text: string) => () => ({
          tools: [{ name: name("browser_type"), input: { browser, ref: ref(label), text, intent: `Enter ${label}` } }],
        });
        const results: string[] = [];
        const record = (req: { toolResults: Array<{ text: string }> }) => results.push(last(req));
        const steps = [
          () => ({ tools: [{ name: name("browser_open"), input: { url: `http://127.0.0.1:${site.port}/` } }] }),
          (req: { toolResults: Array<{ text: string }> }) => {
            snap = last(req);
            browser = /Opened browser (b\d+)/.exec(snap)![1]!;
            return type("Card number", "4242424242424242")();
          },
          ...[
            type("Expiry \\(MM/YY\\)", "12/29"),
            type("CVC", "123"),
            type("Gift card number", GIFT),
            type("Loyalty number", LOYALTY),
            type("Trade-in phone IMEI", IMEI),
            // The page's card field just before the vault's card goes in: what the agent typed must not be there.
            () => {
              cardBefore = t.app.services.browsers
                .forUser(browser)
                .evaluate(() => (document.getElementById("cn") as HTMLInputElement).value)
                .catch((e: unknown) => `couldn't read the field: ${String(e)}`);
              return type("Card number", "{{vault:visa}}")();
            },
            type("Card number", ""),
            () => ({
              tools: [
                {
                  name: name("browser_click"),
                  input: { browser, ref: /button "Review" \[ref=(e\d+)\]/.exec(snap)![1]!, intent: "Review" },
                },
              ],
            }),
          ].map((next) => (req: { toolResults: Array<{ text: string }> }) => (record(req), next())),
          (req: { toolResults: Array<{ text: string }> }) => (record(req), { text: "Done." }),
        ];
        if (where === "chat") {
          t.fake.enqueue(...steps);
          await t.ask(t.mainChatId, "fill in the checkout");
        } else {
          const w = t.app.services.chats.createWorker(t.mainChatId, "Checkout", { waiting: true });
          t.app.services.chats.addMessage(w.id, "system", [{ type: "text", text: "Fill in the checkout" }]);
          t.fake.enqueueWorker(...steps);
          t.app.services.turns.fillSlots();
          await until("the worker to finish", () => results.length === 9, 90_000);
        }
        const [card, expiry, cvc, gift, loyalty, imei, vault, clear, review] = results;
        for (const refused of [card, expiry, cvc]) expect(refused).toContain("card details are the user's to enter");
        for (const through of [gift, loyalty, imei, vault, clear]) expect(through).toStartWith("Typed.");
        expect(review).toContain("the order needs card details");
        expect(await cardBefore).toBe("");
        await until("the page to get the values", () => typed.loyalty === LOYALTY && typed.imei === IMEI && typed.gift === GIFT, 10_000);
        // The vault's card went in; nothing the agent wrote did.
        expect(typed.exp).toBeUndefined();
        expect(typed.cvc).toBeUndefined();
        expect(Object.values(typed)).not.toContain("4242424242424242");
      }, 150_000);
    });
