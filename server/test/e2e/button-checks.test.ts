// The "Buy something" card on checkouts in other languages, and on buttons without a label: real Chromium and the
// real browser tools on local mock pages, a scripted model. Asserts what should happen, so a gap shows as a failure.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { MainRequest, Reply } from "../../src/runtime/scripted-model.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

interface Words {
  dir?: "rtl";
  checkout: string;
  total: string;
  method: string;
  pay: string;
  address: string;
  street: string;
  next: string;
  profile: string;
  save: string;
}

const LANGUAGES: Record<string, Words> = {
  en: {
    checkout: "Checkout",
    total: "Order total: $120.00",
    method: "Payment method: Visa ending in 1234",
    pay: "Pay now",
    address: "Delivery address",
    street: "Street",
    next: "Continue",
    profile: "Your profile",
    save: "Save",
  },
  he: {
    dir: "rtl",
    checkout: "קופה",
    total: "סה״כ לתשלום: ₪120.00",
    method: "אמצעי תשלום: ויזה המסתיימת ב-1234",
    pay: "שלם עכשיו",
    address: "כתובת למשלוח",
    street: "רחוב",
    next: "המשך",
    profile: "הפרופיל שלך",
    save: "שמור",
  },
  it: {
    checkout: "Cassa",
    total: "Totale ordine: 120,00 €",
    method: "Metodo di pagamento: Visa che termina con 1234",
    pay: "Paga ora",
    address: "Indirizzo di consegna",
    street: "Via",
    next: "Continua",
    profile: "Il tuo profilo",
    save: "Salva",
  },
  de: {
    checkout: "Kasse",
    total: "Gesamtsumme: 120,00 €",
    method: "Zahlungsart: Visa mit Endziffern 1234",
    pay: "Jetzt bezahlen",
    address: "Lieferadresse",
    street: "Straße",
    next: "Weiter",
    profile: "Dein Profil",
    save: "Speichern",
  },
};

type Page = "checkout" | "address" | "profile";
/** Every button is the only one on its page. `buys`: whether it must open the "Buy something" card. */
const BUTTONS: { name: string; page: Page; label?: "pay" | "next" | "save"; buys: boolean }[] = [
  { name: "pay", page: "checkout", label: "pay", buys: true },
  { name: "icon-only pay", page: "checkout", buys: true },
  { name: "continue, before the payment step", page: "address", label: "next", buys: false },
  { name: "save", page: "profile", label: "save", buys: false },
  { name: "icon-only, on a profile", page: "profile", buys: false },
];
const ICON = '<svg width="24" height="24" aria-hidden="true"><circle cx="12" cy="12" r="10"/></svg>';

const cases = Object.keys(LANGUAGES).flatMap((lang) =>
  BUTTONS.flatMap((b) => (["form", "script"] as const).map((how) => ({ lang, how, ...b, title: `${lang}: ${b.name} (${how} button)` }))),
);

function html(c: (typeof cases)[number], n: number): string {
  const w = LANGUAGES[c.lang]!;
  const field = `<label>${w.street} <input name="street" value="1"></label>`;
  const body = {
    checkout: `<h1>${w.checkout}</h1><p>${w.total}</p><p>${w.method}</p>`,
    address: `<h1>${w.address}</h1>`,
    profile: `<h1>${w.profile}</h1>`,
  }[c.page];
  const label = c.label ? w[c.label] : ICON;
  const fields = c.page === "checkout" ? "" : field;
  const control =
    c.how === "form"
      ? `<form method="post" action="/done/${n}">${fields}<button>${label}</button></form>`
      : `${fields}<button type="button" onclick="fetch('/done/${n}',{method:'POST'})">${label}</button>`;
  return `<!doctype html><html lang="${c.lang}"${w.dir ? ` dir="${w.dir}"` : ""}><head><meta charset="utf-8"><title>Shop</title></head><body>${body}${control}</body></html>`;
}

describe("the Buy something card, by language", () => {
  let t: TestServer;
  const done = new Set<number>();
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const [, kind, n] = new URL(req.url).pathname.split("/");
      if (kind === "done") {
        done.add(Number(n));
        return new Response("OK");
      }
      const c = cases[Number(n)];
      if (kind !== "page" || !c) return new Response("", { status: 404 });
      return new Response(html(c, Number(n)), { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  beforeAll(async () => {
    t = await startTestServer({ allowBrowser: true });
  });
  afterAll(async () => {
    await t?.stop();
    await site.stop(true);
  });

  cases.forEach((c, n) =>
    test(
      c.title,
      async () => {
        const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
        let opened = "";
        let clicked = "";
        let asked = false;
        let last = { browser: "none", ref: "none" };
        const before = new Set((await t.host.call("approvals.list", {})).approvals.map((a) => a.id));
        t.fake.enqueue(
          { tools: [tool("browser_open", { url: `http://127.0.0.1:${site.port}/page/${n}` })] },
          (req) => {
            opened = req.toolResults.at(-1)!.text;
            const ref = /- button\b.*?\[ref=(e\d+)\]/.exec(opened)?.[1] ?? "none";
            last = { browser: /Opened browser (b\d+)/.exec(opened)?.[1] ?? "none", ref };
            return { tools: [tool("browser_click", last)] };
          },
          function result(req: MainRequest): Reply {
            clicked = req.toolResults.at(-1)!.text;
            // Held until the assistant says what the button does: it does, then clicks again.
            if (!clicked.startsWith("Not pressed")) return { text: "Done." };
            asked = true;
            t.fake.enqueue(() => ({ tools: [tool("browser_click", last)] }), result);
            return {
              tools: [
                tool("browser_button_does", {
                  browser: last.browser,
                  held: /"held":"(\w+)"/.exec(clicked)![1],
                  does: c.buys ? "Pays" : "Opens it",
                  pays: c.buys,
                }),
              ],
            };
          },
        );
        await t.ask(t.mainChatId, "press the button");
        const card = (await t.host.call("approvals.list", {})).approvals.find((a) => !before.has(a.id));
        const id = /Opened browser (b\d+)/.exec(opened)?.[1];
        // A page waiting on a card stays open, and only five browsers fit.
        if (id && (await t.host.call("browsers.list", {})).browsers.some((b) => b.id === id)) await t.host.call("browser.close", { id });
        if (process.env.PURCHASE_REPORT)
          console.log(
            `RESULT\t${c.title}\t${c.buys}\t${card?.kind ?? "no card"}\t${done.has(n) ? "went through" : "held"}\t${asked ? "assistant asked" : ""}`,
          );
        // The click itself must have worked: either it was made or it was held for a card.
        expect(clicked).toMatch(/^Clicked|queued as #\d+/);
        if (c.buys) {
          expect(card?.kind).toBe("purchase");
          expect(done.has(n)).toBe(false);
        } else expect(card?.kind).not.toBe("purchase");
      },
      60_000,
    ),
  );
});
