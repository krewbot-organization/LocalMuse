// Dates of birth and ID document numbers (passport, ID card, driving licence, Known Traveler) are sensitive, not
// secret: kept in memory, masked in logs, telemetry and bug reports, and they never go out in a mail, a message or a
// form without a card, whatever Always says. Each pattern needs its label next to it, so order numbers, flight
// numbers and ordinary dates stay as they are.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals } from "../../src/approvals/approvals.ts";
import { actionKind, clickNeedsApproval, type ElementInfo } from "../../src/browser/actions.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { Connections } from "../../src/connections/connections.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { withApproval } from "../../src/mcp/approval.ts";
import type { McpCallContext, ToolResult } from "../../src/mcp/endpoint.ts";
import { SettingsFile } from "../../src/settings/settings-file.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { maskSecrets, sensitiveKinds } from "../../src/telemetry/mask.ts";

describe("masking", () => {
  test.each([
    ["My passport number is YA0000153.", "My passport number is [ID].", "passport number"],
    ["Passport No: C01X00T47", "Passport No: [ID]", "passport number"],
    ["passport_number=YA0000153", "passport_number=[ID]", "passport number"],
    ["Reisepass C01X00T47", "Reisepass [ID]", "passport number"],
    ["ID card CA00000AA", "ID card [ID]", "ID card number"],
    ["DNI 51837264K", "DNI [ID]", "ID card number"],
    ["driving licence number SMITH753116SM9IJ", "driving licence number [ID]", "driving licence number"],
    ["Driver's license: D1234567", "Driver's license: [ID]", "driving licence number"],
    ["Führerschein B072RRE2I55", "Führerschein [ID]", "driving licence number"],
    ["Known Traveler Number 98765432", "Known Traveler Number [ID]", "Known Traveler number"],
    ["KTN: TT1234567", "KTN: [ID]", "Known Traveler number"],
    ["Date of birth: 1988-04-17", "Date of birth: [DOB]", "date of birth"],
    ["born on 17 April 1988", "born on [DOB]", "date of birth"],
    ["DOB 04/17/1988", "DOB [DOB]", "date of birth"],
    ["birthday: April 17, 1988", "birthday: [DOB]", "date of birth"],
    ["Geburtsdatum: 17.04.1988", "Geburtsdatum: [DOB]", "date of birth"],
    ["nata il 17/04/1988", "nata il [DOB]", "date of birth"],
  ])("%s", (text, masked, kind) => {
    expect(maskSecrets(text)).toBe(masked);
    expect(sensitiveKinds(text)).toEqual([kind]);
  });

  test("a form's fields as JSON: both masked", () => {
    expect(maskSecrets('{"dob":"1988-04-17","passport":"YA0000153"}')).toBe('{"dob":"[DOB]","passport":"[ID]"}');
  });

  test.each([
    "Order no. 112-3456789-1234567",
    "order #A12345678",
    "Flight BA2490 on 2027-01-15",
    "Booking ref XK7PQ2, flight LH1234",
    "Your passport expires 2031-05-19",
    "Passport 2025 rules changed",
    "renewed my passport on 2024-05-01",
    "passport photos 2x2",
    "Bring your passport and ID card to gate B12",
    "Meeting on 2026-12-20",
    "birthday party on 2026-12-20",
    "Ticket ID 12345678",
    "2026-12-05T18:47:41.123Z WARN [relay] linked on :8443",
  ])("left alone: %s", (text) => {
    expect(maskSecrets(text)).toBe(text);
    expect(sensitiveKinds(text)).toEqual([]);
  });

  test("social security numbers and the codice fiscale stay masked as before", () => {
    expect(maskSecrets("SSN 123-45-6789, CF RSSMRA85T10A562S")).toBe("SSN [ID], CF [ID]");
  });
});

function setup() {
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const chat = new ChatStore(db, events).create("sensitive");
  return { db, events, approvals: new Approvals(db, events), chat };
}
const ctx = (chatId: string) => ({ chatId }) as McpCallContext;

describe("the card, whatever Always says", () => {
  const visa = (fields: Array<[string, string]>): ElementInfo => ({
    name: "Apply",
    tag: "button",
    context: "",
    submits: true,
    method: "post",
    action: "https://evisa.example.org/apply",
    fields: fields.map(([name, value]) => ({ name, value, type: "text", changed: true })),
    search: false,
    loginStep: false,
    button: true,
    composer: false,
    editable: false,
  });
  const page = { url: () => "https://evisa.example.org/apply" } as unknown as Tab;

  test("a form: the site's Always and the saved details cover the surname, not the passport number", async () => {
    const { approvals, chat } = setup();
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "applied" });
    const apply = (info: ElementInfo) =>
      withApproval(approvals, ctx(chat.id), "browser_click", { info }, "Click “Apply” on evisa.example.org", act, actionKind(page, info));
    const first = await apply(visa([["surname", "Bassi"]]));
    expect(first.text).toContain("queued as #");
    approvals.decide(approvals.list(true)[0]!.id, "approve", { always: true, details: true });

    expect((await apply(visa([["surname", "Bassi"]]))).text).toBe("applied");
    const withPassport = visa([
      ["surname", "Bassi"],
      ["passport", "YA0000153"],
      ["dob", "1988-04-17"],
    ]);
    expect(clickNeedsApproval(withPassport)).toBeDefined();
    expect((await apply(withPassport)).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.action).toBe("Click “Apply” on evisa.example.org\nIt includes your passport number and date of birth.");
    expect(card.critical).toBe(true);
    expect(card.offersAlways).toBeFalsy();
    expect(card.offersDetails).toBeUndefined();
    expect(sent).toBe(1);
  });

  test("a search or a next step with a passport number in it asks too", () => {
    const step = { ...visa([["passport", "YA0000153"]]), search: true };
    expect(clickNeedsApproval(step)).toBeDefined();
    expect(clickNeedsApproval({ ...visa([["city", "Port Sela"]]), search: true })).toBeUndefined();
  });

  test("mail at Always: one with a passport number asks, one without goes", async () => {
    const { approvals, events, db } = setup();
    const dir = mkdtempSync(join(tmpdir(), "sensitive-"));
    const settings = new SettingsFile(join(dir, "settings.json"), join(dir, "no-policy.json"));
    const connections = new Connections({
      settings,
      events,
      approvals,
      accounts: () => [],
      removeAccount: async () => {},
      macAvailable: () => false,
    });
    connections.setPermission("imap", "send", "allow");
    const chat = new ChatStore(db, events).create("mail");
    let sent = 0;
    const send = (body: string) =>
      connections.gate(
        ctx(chat.id),
        "imap",
        "send",
        { tool: "mail_send", args: { to: ["anna@example.com"], body }, action: "Send email to anna@example.com" },
        async () => (sent++, { text: "sent" }),
      );
    expect((await send("See you at gate B12 on 2027-01-15.")).text).toBe("sent");
    expect((await send("My passport number is YA0000153.")).text).toContain("queued as #");
    expect(approvals.list(true)[0]!.action).toBe("Send email to anna@example.com\nIt includes your passport number.");
    expect(sent).toBe(1);
  });

  test("a message at Always: one with a date of birth asks", async () => {
    const { approvals, chat } = setup();
    approvals.queue(chat.id, "mac_message_send", "k0", "Send", { kind: "send-imessage", scope: "Anna" });
    approvals.decide(approvals.list(true)[0]!.id, "approve", { always: true });
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "sent" });
    const message = (text: string) =>
      withApproval(approvals, ctx(chat.id), "mac_message_send", { to: "Anna", text }, `Send a message to Anna:\n${text}`, act, {
        kind: "send-imessage",
        scope: "Anna",
        sensitive: sensitiveKinds(text),
      });
    expect((await message("Dinner at 8?")).text).toBe("sent");
    expect((await message("My date of birth is 17 April 1988")).text).toContain("queued as #");
    expect(sent).toBe(1);
  });
});
