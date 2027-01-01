// "Always allow sending these details to any site" (owner 2026-12-05: entry forms on a site and
// the like; "make sure it's not false positives"). The form check, the card's choice, and the call that then goes
// without a card on another site.
import { describe, expect, test } from "bun:test";
import { actionKind, type ElementInfo, type Field } from "../../src/browser/actions.ts";
import { agreesOnly, formDetails, optIns } from "../../src/browser/details.ts";
import { sensitiveSent } from "../../src/browser/actions.ts";
import { scopeCovers } from "../../src/permissions/kinds.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { Approvals } from "../../src/approvals/approvals.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { withApproval } from "../../src/mcp/approval.ts";
import type { McpCallContext, ToolResult } from "../../src/mcp/endpoint.ts";

const typed = (name: string, value: string, type = "text"): Field => ({ name, value, type, changed: true });
const box = (label: string, changed = true): Field => ({ name: "box", value: "on", type: "checkbox", changed, label });

/** A sign-up form for a prize draw, with made-up details. */
function entryForm(extra: Field[] = [], over: Partial<ElementInfo> = {}): ElementInfo {
  return {
    name: "Enter",
    tag: "button",
    context: "",
    submits: true,
    method: "post",
    action: "https://promos.example.com/enter",
    fields: [
      { name: "formId", value: "435943", hidden: true },
      { name: "campaignId", value: "356771", hidden: true },
      { name: "source", value: "example", hidden: true },
      typed("name_Firstname", "Ann"),
      typed("name_Lastname", "Example"),
      typed("email", "ann@example.com", "email"),
      ...extra,
    ],
    search: false,
    loginStep: false,
    button: true,
    composer: false,
    editable: false,
    ...over,
  };
}

describe("which forms the rule can cover", () => {
  test("an entry form: the three details typed; the page's hidden fields don't count", () => {
    expect(formDetails(entryForm())).toEqual(["Ann", "Example", "ann@example.com"]);
  });

  test("a box that agrees to the rules or confirms age is fine; one that opts in to anything isn't", () => {
    expect(formDetails(entryForm([box("I agree to the Official Rules")]))).toBeDefined();
    expect(formDetails(entryForm([box("I am 18 years of age or older")]))).toBeDefined();
    for (const label of [
      "Newsletter Offers",
      "Yes, send me special offers from Example Co and its partners",
      "I agree to the Official Rules and to receive emails",
      "Sign me up for SMS alerts",
      "Subscribe to updates",
      "", // no label: can't be told
      "Check this box",
    ])
      expect(formDetails(entryForm([box(label)])), label).toBeUndefined();
  });

  test("a box the page ticked itself still has to be an agreement (a pre-ticked newsletter is an opt-in)", () => {
    expect(formDetails(entryForm([box("Newsletter Offers", false)]))).toBeUndefined();
  });

  test("anything else of the agent's asks: a choice, an answer in its words, a password, an unnamed field", () => {
    expect(formDetails(entryForm([{ name: "plan", value: "b", type: "radio", changed: true, label: "Plan B" }]))).toBeUndefined();
    expect(formDetails(entryForm([{ name: "why", value: "I love it", type: "textarea", changed: true }]))).toBeUndefined();
    expect(formDetails(entryForm([], { password: true }))).toBeUndefined();
    expect(formDetails(entryForm([], { unnamed: 1 }))).toBeUndefined();
    // A field read without its type (before the details rule): nothing known.
    expect(formDetails(entryForm([{ name: "x", value: "y" }]))).toBeUndefined();
  });

  test("defaults the page put there are its own; a choice it made and the agent left alone doesn't ask", () => {
    expect(formDetails(entryForm([{ name: "country", value: "US", type: "select-one", changed: false }]))).toBeDefined();
    expect(formDetails(entryForm([{ name: "ref", value: "sistersite", type: "text", changed: false }]))).toEqual([
      "Ann",
      "Example",
      "ann@example.com",
    ]);
  });

  test("paying, speaking and destroying keep their own cards", () => {
    expect(formDetails(entryForm([], { name: "Pay now" }))).toBeUndefined();
    expect(formDetails(entryForm([], { name: "Post" }))).toBeUndefined();
    expect(formDetails(entryForm([], { name: "Delete account" }))).toBeUndefined();
  });

  test("not a form submit, or nothing typed: no details", () => {
    expect(formDetails(entryForm([], { submits: false }))).toBeUndefined();
    expect(formDetails(entryForm([], { fields: [{ name: "formId", value: "1", hidden: true }] }))).toBeUndefined();
  });

  test("agreesOnly", () => {
    expect(agreesOnly("I have read and agree to the Terms and Conditions")).toBe(true);
    expect(agreesOnly("I agree to receive marketing")).toBe(false);
  });
});

// Hosted 2026-12-20 and 12-21, an entry form from a scan: its state was picked from a list, and it asked every time.
const pick = (name: string, value: string, label = ""): Field => ({ name, value, type: "select-one", changed: true, label });
/** A game show's spin-to-win entry, with made-up details. */
function spin(extra: Field[] = []): ElementInfo {
  const info = entryForm([
    typed("mailing_address", "12 Example St, Apt 3"),
    typed("city", "Springfield"),
    pick("state", "NY", "State *"),
    typed("zip_code", "10001"),
    {
      name: "confirm_details",
      value: "1",
      type: "checkbox",
      changed: true,
      label: "I confirm that my email address and mailing address are correct and can be used to deliver a prize.",
    },
    {
      name: "age_confirmed",
      value: "1",
      type: "checkbox",
      changed: true,
      label: "By clicking Spin Now, I agree to the Game Show Network’s",
    },
    ...extra,
  ]);
  return { ...info, name: "SPIN NOW", fields: [{ name: "entry_action", value: "spin", hidden: true }, ...info.fields] };
}
const SPUN = ["Ann", "Example", "ann@example.com", "12 Example St, Apt 3", "Springfield", "NY", "10001"];

describe("a choice picked from a list", () => {
  test("a state picked from a list is a detail like the rest", () => {
    expect(formDetails(spin())).toEqual(SPUN);
    expect(formDetails(entryForm([pick("country", "United States", "Country")]))).toContain("United States");
  });

  test("a list that opts in, answers yes or no, or holds only a number still asks", () => {
    expect(formDetails(entryForm([pick("news", "Weekly", "Send me the newsletter")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("partner_offers", "Monthly")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("member", "Yes", "Are you an Inner Circle member?")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("rooms", "3", "Rooms")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("qty", "2")]))).toBeUndefined();
    expect(formDetails(entryForm([{ name: "plan", value: "b", type: "radio", changed: true, label: "Plan B" }]))).toBeUndefined();
  });
});

describe("the card and the call", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("entries");
    return { approvals: new Approvals(db, events), chat };
  }
  const page = (url: string) => ({ url: () => url }) as unknown as Tab;
  const ctx = (chatId: string) => ({ chatId }) as McpCallContext;

  test("the card offers the details; once saved, the same details go without a card on another site", async () => {
    const { approvals, chat } = setup();
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "entered" });
    const enter = (url: string, info = entryForm()) =>
      withApproval(approvals, ctx(chat.id), "browser_click", { url, info }, "Click “Enter”", act, actionKind(page(url), info));

    expect((await enter("https://promos.example.com/draw")).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.offersDetails).toEqual(["Ann", "Example", "ann@example.com"]);
    expect(card.offersAlways).toBe(true); // this site, as before
    approvals.decide(card.id, "approve", { details: true });
    expect(approvals.alwaysList().map((a) => a.label)).toContain("Send “ann@example.com” in forms on any site");

    // Another site, the same details in another case: no card.
    const other = entryForm();
    other.fields = other.fields.map((f) => (f.name === "email" ? { ...f, value: " Ann@Example.com " } : f));
    expect((await enter("https://offers.example.net/draw", other)).text).toBe("entered");

    // A phone that isn't saved: it asks, and its card offers all four.
    expect((await enter("https://win.example.org/win", entryForm([typed("phone", "5551234567", "tel")]))).text).toContain("queued as #");
    expect(approvals.list(true)[0]!.offersDetails).toContain("5551234567");

    // A newsletter box ticked: it asks, and offers no details.
    expect((await enter("https://shop.example.org/win", entryForm([box("Newsletter Offers")]))).text).toContain("queued as #");
    expect(approvals.list(true)[0]!.offersDetails).toBeUndefined();

    // Back to Ask on the email: the next entry asks again.
    approvals.backToAsk("browser-details", "ann@example.com");
    expect((await enter("https://prizes.example.net/win")).text).toContain("queued as #");
    expect(sent).toBe(1);
  });

  test("details can only be saved from a card that offers them, and only when approving", async () => {
    const { approvals, chat } = setup();
    const plain = approvals.queue(chat.id, "browser_click", "k1", "Click", { kind: "browser-act", scope: "example.com" });
    expect(() => approvals.decide(plain.id, "approve", { details: true })).toThrow();
    const withDetails = approvals.queue(chat.id, "browser_click", "k2", "Click", {
      kind: "browser-act",
      scope: "example.com",
      details: ["Ann"],
    });
    expect(() => approvals.decide(withDetails.id, "reject", { details: true })).toThrow();
    expect(approvals.detailsSaved(["Ann"])).toBe(false);
  });
});

describe("the spin-to-win entry from a scan", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("Morning entry pass");
    return { approvals: new Approvals(db, events), chat };
  }
  const page = (url: string) => ({ url: () => url }) as unknown as Tab;
  const ctx = (chatId: string) => ({ chatId }) as McpCallContext;

  test("the first entry offers to always send its details, the state included; then entries go without a card", async () => {
    const { approvals, chat } = setup();
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "entered" });
    const enter = (info = spin()) =>
      withApproval(
        approvals,
        ctx(chat.id),
        "browser_click",
        { url: "https://www.example-tv.com/win", info },
        "Click “SPIN NOW”",
        act,
        actionKind(page("https://www.example-tv.com/win"), info),
      );
    expect((await enter()).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.offersDetails).toEqual(SPUN);
    approvals.decide(card.id, "approve", { details: true });
    // The next day's entry, the state picked again: no card.
    expect((await enter()).text).toBe("entered");
    // A newsletter list on the same form still asks.
    expect(await enter(spin([pick("news", "Daily", "Email me news and offers")]))).toMatchObject({
      text: expect.stringContaining("queued as #"),
    });
    expect(sent).toBe(1);
  });
});

describe("a waiting card that the rules allow now", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("scan");
    const approvals = new Approvals(db, events);
    const told: number[] = [];
    approvals.onDecision = (a) => told.push(a.id);
    return { approvals, chat, told };
  }

  test("saving a card's details approves the other cards waiting on the same details", () => {
    const { approvals, chat, told } = setup();
    const a = approvals.queue(chat.id, "browser_click", "k1", "Click", {
      kind: "browser-act",
      scope: "a.example",
      details: ["Ann", "ann@example.com"],
    });
    const b = approvals.queue(chat.id, "browser_click", "k2", "Click", {
      kind: "browser-act",
      scope: "b.example",
      details: ["ann@example.com"],
    });
    const c = approvals.queue(chat.id, "browser_click", "k3", "Click", { kind: "browser-act", scope: "c.example", details: ["Bob"] });
    approvals.decide(a.id, "approve", { details: true });
    expect(approvals.list(true).map((x) => x.id)).toEqual([c.id]);
    expect(told).toEqual([a.id, b.id]);
  });

  test("an Always approves the waiting cards it covers, never a card that takes the passcode", () => {
    const { approvals, chat, told } = setup();
    const a = approvals.queue(chat.id, "browser_click", "k1", "Click", { kind: "browser-act", scope: "x.example" });
    const b = approvals.queue(chat.id, "browser_click", "k2", "Click", { kind: "browser-act", scope: "x.example" });
    const pay = approvals.queue(chat.id, "browser_click", "k3", "Click “Pay”", { kind: "purchase", scope: "" });
    approvals.decide(a.id, "approve", { always: true });
    expect(told).toEqual([a.id, b.id]);
    expect(approvals.list(true).map((x) => x.id)).toEqual([pay.id]);
  });

  test("at start, a shell command the guard allows now is approved; one it still asks about waits", () => {
    const { approvals, chat, told } = setup();
    const key = (command: string) => JSON.stringify({ kind: "bash", command });
    const ok = approvals.queue(chat.id, "Bash", key("cat >> log.md <<'EOF'\n. note\nEOF"), "cat >> log.md", {
      kind: "shell-code",
      scope: "",
    });
    const still = approvals.queue(chat.id, "Bash", key("git push"), "git push", { kind: "shell-code", scope: "" });
    approvals.recheckWaiting((call) => (call as { command: string }).command.startsWith("cat"));
    expect(told).toEqual([ok.id]);
    expect(approvals.list(true).map((x) => x.id)).toEqual([still.id]);
  });
});

// Owner 2026-12-21: scans never tick opt-ins (no card: untick, or skip that entry), and the date of birth gets an Always
// for every site's forms ("Always share this information as an action in the card to enable dob sharing always").
describe("opt-ins and the date of birth on a scan's entry", () => {
  const optin = (name: string, label = ""): Field => ({ name, value: "1", type: "checkbox", changed: true, label });
  function setup(scheduled: boolean) {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("Morning entry pass");
    if (scheduled) db.query("UPDATE chats SET schedule_id = 's1' WHERE id = ?").run(chat.id);
    return { approvals: new Approvals(db, events), chat };
  }
  const page = (url: string) => ({ url: () => url }) as unknown as Tab;
  const ctx = (chatId: string) => ({ chatId }) as McpCallContext;
  const run = (approvals: Approvals, chatId: string, url: string, info: ElementInfo, act: () => Promise<ToolResult>) =>
    withApproval(approvals, ctx(chatId), "browser_click", { url, info }, "Click “Enter”", act, actionKind(page(url), info));

  test("which ticked boxes opt in: by their label, or by their name when they have none", () => {
    expect(optIns(entryForm([optin("optin1"), optin("optin3")]))).toEqual(["optin1", "optin3"]);
    expect(optIns(entryForm([box("Yes, send me offers from our partners")]))).toEqual(["Yes, send me offers from our partners"]);
    expect(optIns(entryForm([box("I agree to the Official Rules"), box("Newsletter", false)]))).toEqual([]);
  });

  test("a scan's entry with an opt-in ticked is refused with no card; in a chat the person started it asks", async () => {
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "entered" });
    const scan = setup(true);
    const r = await run(scan.approvals, scan.chat.id, "https://promos.example.com/enter", entryForm([optin("optin1")]), act);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Untick it");
    // Neutral, and only this one is left out: the run goes on with the rest of its task.
    expect(r.text).toContain("leave this one out, go on with the rest of the task");
    expect(scan.approvals.list(true)).toEqual([]);
    const chat = setup(false);
    expect((await run(chat.approvals, chat.chat.id, "https://promos.example.com/enter", entryForm([optin("optin1")]), act)).text).toContain(
      "queued as #",
    );
    expect(sent).toBe(0);
  });

  test("a date of birth in parts asks once with “Always share my date of birth”; then no site's form asks for it", async () => {
    const { approvals, chat } = setup(true);
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "entered" });
    const entry = () =>
      entryForm([
        pick("date_of_birth_month", "08", "Month"),
        pick("date_of_birth_year", "1990", "Year"),
        box("I have read and understand the Official Rules, Terms of Use, and Privacy Policy."),
      ]);
    expect((await run(approvals, chat.id, "https://www.chocolate.example.com/win", entry(), act)).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.action).toContain("It includes your date of birth.");
    expect(card.alwaysLabel).toBe("Always share my date of birth");
    expect(card.offersDetails).toEqual(["Ann", "Example", "ann@example.com"]);
    // Without saving the details, the date of birth alone doesn't open other sites' forms.
    approvals.decide(card.id, "approve", { always: true });
    expect((await run(approvals, chat.id, "https://www.second.example.net/win", entry(), act)).text).toContain("queued as #");
    // With them saved too (the card's other choice): no site's form asks.
    approvals.decide(approvals.list(true)[0]!.id, "approve", { details: true });
    expect((await run(approvals, chat.id, "https://www.other.example.org/win", entry(), act)).text).toBe("entered");
    expect(sent).toBe(1);
    // The sites' own acts aren't Always: only the date of birth is.
    expect(approvals.isAlways([{ kind: "browser-act", scope: "chocolate.example.com" }])).toBe(false);
    // A mail or a message to a person isn't a site's form.
    expect(scopeCovers("sensitive-send", "date of birth → any site", "date of birth → ann@example.com")).toBe(false);
    expect(scopeCovers("sensitive-send", "date of birth → any site", "passport number → example.com")).toBe(false);
  });
});

// Review of this change: what it must not loosen.
describe("what the scan fixes don't loosen", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("scan");
    const approvals = new Approvals(db, events);
    const told: number[] = [];
    approvals.onDecision = (a) => told.push(a.id);
    return { approvals, chat, told, db };
  }

  test("the date of birth's Always doesn't approve another site's card whose details aren't saved", () => {
    const { approvals, chat, told } = setup();
    const dob = { kind: "sensitive-send", scope: "date of birth → any site" };
    const a = approvals.queue(chat.id, "browser_click", "k1", "Click", {
      kind: "browser-act",
      scope: "a.example",
      asks: [dob],
      details: ["Ann"],
    });
    const b = approvals.queue(chat.id, "browser_click", "k2", "Click", {
      kind: "browser-act",
      scope: "b.example",
      asks: [dob],
      details: ["Ann", "12 Example St"],
    });
    approvals.decide(a.id, "approve", { always: true });
    expect(told).toEqual([a.id]);
    expect(approvals.list(true).map((x) => x.id)).toEqual([b.id]);
  });

  test("the date of birth's Always is for sites' forms: not a person, a channel or an address", () => {
    for (const where of ["ann@example.com", "Dr. Smith", "slack.com/#general", "form on 127.0.0.1", "form on localhost"])
      expect([where, scopeCovers("sensitive-send", "date of birth → any site", `date of birth → ${where}`)]).toEqual([where, false]);
    expect(scopeCovers("sensitive-send", "date of birth → any site", "date of birth → form on www.example.co.uk")).toBe(true);
    // A chat or a message on a site is a person: only a form is covered.
    expect(scopeCovers("sensitive-send", "date of birth → any site", "date of birth → messenger.com")).toBe(false);
  });

  test("identity numbers are never offered as details", () => {
    for (const f of [
      typed("id_number", "123456789"),
      typed("document_no", "AB1234567"),
      typed("license", "D1234567"),
      typed("ssnLast4", "1234"),
    ])
      expect([f.name, formDetails(entryForm([f]))]).toEqual([f.name, undefined]);
  });

  test("a date of birth by any of its usual names is the date of birth, not a detail", () => {
    for (const name of ["birthYear", "dobDay", "bday", "b_day", "geburtsdatum", "fecha_nacimiento", "date-naissance"]) {
      expect([name, sensitiveSent(entryForm([pick(name, "August")]))]).toEqual([name, ["date of birth"]]);
      expect([name, formDetails(entryForm([pick(name, "August")]))]).toEqual([name, ["Ann", "Example", "ann@example.com"]]);
    }
  });

  test("a list's answer isn't a detail; its option as shown is", () => {
    expect(formDetails(entryForm([pick("freq", "Weekly", "How often should we email you?")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("src", "Facebook", "How did you hear about us?")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("consent", "Yes please")]))).toBeUndefined();
    expect(formDetails(entryForm([pick("consent", "Sí")]))).toBeUndefined();
    expect(formDetails(entryForm([{ ...pick("state", "33", "State"), text: "New York" }]))).toContain("New York");
    expect(formDetails(entryForm([pick("entry[state_id]", "New York"), pick("country_id", "United States")]))).toContain("United States");
  });

  test("an Always set through an app's own level approves a waiting card once", () => {
    const { approvals, chat, told, db } = setup();
    // A kind with levels of its own: setting the level saves the Always, then refreshes the list (as connections do).
    approvals.levels.set("browser-act", (scope) => {
      db.query("INSERT INTO always_allowed (kind, scope, created_at) VALUES ('browser-act', ?, 0)").run(scope);
      approvals.refreshAlways();
    });
    const a = approvals.queue(chat.id, "browser_click", "k1", "Do", { kind: "browser-act", scope: "x.example" });
    approvals.decide(a.id, "approve", { always: true });
    expect(told).toEqual([a.id]);
  });
});
