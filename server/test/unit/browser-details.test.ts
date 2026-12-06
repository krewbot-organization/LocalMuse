// "Always allow sending these details to any site" (owner 2026-12-05: contest entries on hgtv.com and
// the like; "make sure it's not false positives"). The form check, the card's choice, and the call that then goes
// without a card on another site.
import { describe, expect, test } from "bun:test";
import { actionKind, type ElementInfo, type Field } from "../../src/browser/actions.ts";
import { agreesOnly, formDetails } from "../../src/browser/details.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { Approvals } from "../../src/approvals/approvals.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { withApproval } from "../../src/mcp/approval.ts";
import type { McpCallContext, ToolResult } from "../../src/mcp/endpoint.ts";

const typed = (name: string, value: string, type = "text"): Field => ({ name, value, type, changed: true });
const box = (label: string, changed = true): Field => ({ name: "box", value: "on", type: "checkbox", changed, label });

/** hgtv.com's sweepstakes entry, as the owner's card showed it (2026-12-05). */
function hgtv(extra: Field[] = [], over: Partial<ElementInfo> = {}): ElementInfo {
  return {
    name: "Enter",
    tag: "button",
    context: "",
    submits: true,
    method: "post",
    action: "https://www.hgtv.com/sweeps/enter",
    fields: [
      { name: "formId", value: "435943", hidden: true },
      { name: "campaignId", value: "356771", hidden: true },
      { name: "source", value: "hgtv", hidden: true },
      typed("name_Firstname", "Lorenzo"),
      typed("name_Lastname", "Norcini"),
      typed("email", "free.gpu.0@gmail.com", "email"),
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
  test("hgtv's entry: the three details typed; the page's hidden fields don't count", () => {
    expect(formDetails(hgtv())).toEqual(["Lorenzo", "Norcini", "free.gpu.0@gmail.com"]);
  });

  test("a box that agrees to the rules or confirms age is fine; one that opts in to anything isn't", () => {
    expect(formDetails(hgtv([box("I agree to the Official Rules")]))).toBeDefined();
    expect(formDetails(hgtv([box("I am 18 years of age or older")]))).toBeDefined();
    for (const label of [
      "Newsletter Offers",
      "Yes, send me special offers from HGTV and its partners",
      "I agree to the Official Rules and to receive emails",
      "Sign me up for SMS alerts",
      "Subscribe to updates",
      "", // no label: can't be told
      "Check this box",
    ])
      expect(formDetails(hgtv([box(label)])), label).toBeUndefined();
  });

  test("a box the page ticked itself still has to be an agreement (a pre-ticked newsletter is an opt-in)", () => {
    expect(formDetails(hgtv([box("Newsletter Offers", false)]))).toBeUndefined();
  });

  test("anything else of the agent's asks: a choice, an answer in its words, a password, an unnamed field", () => {
    expect(formDetails(hgtv([{ name: "state", value: "NY", type: "select-one", changed: true }]))).toBeUndefined();
    expect(formDetails(hgtv([{ name: "plan", value: "b", type: "radio", changed: true, label: "Plan B" }]))).toBeUndefined();
    expect(formDetails(hgtv([{ name: "why", value: "I love it", type: "textarea", changed: true }]))).toBeUndefined();
    expect(formDetails(hgtv([], { password: true }))).toBeUndefined();
    expect(formDetails(hgtv([], { unnamed: 1 }))).toBeUndefined();
    // A field read without its type (before the details rule): nothing known.
    expect(formDetails(hgtv([{ name: "x", value: "y" }]))).toBeUndefined();
  });

  test("defaults the page put there are its own; a choice it made and the agent left alone doesn't ask", () => {
    expect(formDetails(hgtv([{ name: "country", value: "US", type: "select-one", changed: false }]))).toBeDefined();
    expect(formDetails(hgtv([{ name: "ref", value: "sistersite", type: "text", changed: false }]))).toEqual([
      "Lorenzo",
      "Norcini",
      "free.gpu.0@gmail.com",
    ]);
  });

  test("paying, speaking and destroying keep their own cards", () => {
    expect(formDetails(hgtv([], { name: "Pay now" }))).toBeUndefined();
    expect(formDetails(hgtv([], { name: "Post" }))).toBeUndefined();
    expect(formDetails(hgtv([], { name: "Delete account" }))).toBeUndefined();
  });

  test("not a form submit, or nothing typed: no details", () => {
    expect(formDetails(hgtv([], { submits: false }))).toBeUndefined();
    expect(formDetails(hgtv([], { fields: [{ name: "formId", value: "1", hidden: true }] }))).toBeUndefined();
  });

  test("agreesOnly", () => {
    expect(agreesOnly("I have read and agree to the Terms and Conditions")).toBe(true);
    expect(agreesOnly("I agree to receive marketing")).toBe(false);
  });
});

describe("the card and the call", () => {
  function setup() {
    const db = openDatabase(":memory:");
    const events = new EventHub(db);
    const chat = new ChatStore(db, events).create("contests");
    return { approvals: new Approvals(db, events), chat };
  }
  const page = (url: string) => ({ url: () => url }) as unknown as Tab;
  const ctx = (chatId: string) => ({ chatId }) as McpCallContext;

  test("the card offers the details; once saved, the same details go without a card on another site", async () => {
    const { approvals, chat } = setup();
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "entered" });
    const enter = (url: string, info = hgtv()) =>
      withApproval(approvals, ctx(chat.id), "browser_click", { url, info }, "Click “Enter”", act, actionKind(page(url), info));

    expect((await enter("https://www.hgtv.com/sweeps")).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.offersDetails).toEqual(["Lorenzo", "Norcini", "free.gpu.0@gmail.com"]);
    expect(card.offersAlways).toBe(true); // this site, as before
    approvals.decide(card.id, "approve", { details: true });
    expect(approvals.alwaysList().map((a) => a.label)).toContain("Send “free.gpu.0@gmail.com” in forms on any site");

    // Another site, the same details in another case: no card.
    const other = hgtv();
    other.fields = other.fields.map((f) => (f.name === "email" ? { ...f, value: " Free.GPU.0@gmail.com " } : f));
    expect((await enter("https://www.foodnetwork.com/sweeps", other)).text).toBe("entered");

    // A phone that isn't saved: it asks, and its card offers all four.
    expect((await enter("https://www.travelchannel.com/win", hgtv([typed("phone", "5551234567", "tel")]))).text).toContain("queued as #");
    expect(approvals.list(true)[0]!.offersDetails).toContain("5551234567");

    // A newsletter box ticked: it asks, and offers no details.
    expect((await enter("https://www.diy.com/win", hgtv([box("Newsletter Offers")]))).text).toContain("queued as #");
    expect(approvals.list(true)[0]!.offersDetails).toBeUndefined();

    // Back to Ask on the email: the next entry asks again.
    approvals.backToAsk("browser-details", "free.gpu.0@gmail.com");
    expect((await enter("https://www.cookingchannel.com/win")).text).toContain("queued as #");
    expect(sent).toBe(1);
  });

  test("details can only be saved from a card that offers them, and only when approving", async () => {
    const { approvals, chat } = setup();
    const plain = approvals.queue(chat.id, "browser_click", "k1", "Click", { kind: "browser-act", scope: "example.com" });
    expect(() => approvals.decide(plain.id, "approve", { details: true })).toThrow();
    const withDetails = approvals.queue(chat.id, "browser_click", "k2", "Click", {
      kind: "browser-act",
      scope: "example.com",
      details: ["Lorenzo"],
    });
    expect(() => approvals.decide(withDetails.id, "reject", { details: true })).toThrow();
    expect(approvals.detailsSaved(["Lorenzo"])).toBe(false);
  });
});
