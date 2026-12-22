// Birth dates and ID, tax and social numbers (outside the US Social Security number, which is secret) are sensitive:
// kept in memory, masked in logs, telemetry and bug reports, and a mail, a message, an app or a form that sends one
// asks until the user sets Always for that detail and destination, whatever the channel's own Always says. ID
// document numbers need their label next to them; tax and social numbers are known by shape and checksum, so order,
// booking and phone numbers, IBANs and ordinary dates stay as they are.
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

  test("a US Social Security number or ITIN is a secret: masked, never a sensitive detail", () => {
    expect(maskSecrets("SSN 123-45-6789, ITIN 912-70-1234")).toBe("SSN [ID], ITIN [ID]");
    expect(sensitiveKinds("SSN 123-45-6789")).toEqual([]);
  });

  test.each([
    ["codice fiscale", "CF RSSMRA85T10A562S", "CF [ID]"],
    ["UK National Insurance number", "NINO AB 12 34 56 C", "NINO [ID]"],
    ["German Steuer-ID", "86095742719", "[ID]"],
    ["German Steuer-ID, grouped", "86 095 742 719", "[ID]"],
    ["French NIR", "1 85 05 78 006 084 91", "[ID]"],
    ["Canadian SIN", "130-692-544", "[ID]"],
    ["Australian TFN", "876 543 210", "[ID]"],
    ["Spanish NIF", "00000014Z", "[ID]"],
    ["Spanish NIE", "X1234567L", "[ID]"],
    ["US EIN", "EIN 12-3456789", "EIN [ID]"],
    ["labelled", "Steuer-ID: 86095742719", "Steuer-ID: [ID]"],
  ])("tax or social number, %s", (_name, text, masked) => {
    expect(maskSecrets(text)).toBe(masked);
    expect(sensitiveKinds(text)).toEqual(["tax or social number"]);
  });

  test.each([
    ["a check that fails (Steuer-ID)", "86095742711"],
    ["a check that fails (NIR)", "1 85 05 78 006 084 36"],
    ["a check that fails (SIN and TFN)", "123 456 789"],
    ["a check letter that fails (NIF)", "12345678A"],
    ["a booking number shaped like an EIN", "Booking ref 12-3456789"],
    ["an order number in threes", "Order 123-456-789"],
    ["a long order number", "Order no. 86095742711"],
    ["a phone number", "+49 30 860957427"],
    ["a phone number in groups", "+39 333 123 456"],
    ["a North American phone number", "tel 416 555 0132"],
    ["an IBAN", "IBAN ES91 2100 0418 4502 0005 1332"],
    ["a date", "2026-12-20"],
    ["a flight number", "LH1234"],
  ])("not a tax or social number: %s", (_name, text) => {
    expect(sensitiveKinds(text)).toEqual([]);
    expect(maskSecrets(text)).not.toContain("[ID]");
  });
});

function setup() {
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const chat = new ChatStore(db, events).create("sensitive");
  return { db, events, approvals: new Approvals(db, events), chat };
}
const ctx = (chatId: string) => ({ chatId }) as McpCallContext;

describe("the card, until an Always for that detail and destination", () => {
  const visa = (fields: Array<[string, string]>, host = "evisa.example.org"): [Tab, ElementInfo] => [
    { url: () => `https://${host}/apply` } as unknown as Tab,
    {
      name: "Apply",
      tag: "button",
      context: "",
      submits: true,
      method: "post",
      action: `https://${host}/apply`,
      fields: fields.map(([name, value]) => ({ name, value, type: "text", changed: true })),
      search: false,
      loginStep: false,
      button: true,
      composer: false,
      editable: false,
    },
  ];

  test("a form: the site's Always covers the surname; the passport number asks until its own Always for that site", async () => {
    const { approvals, chat } = setup();
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "applied" });
    const apply = ([page, info]: [Tab, ElementInfo]) =>
      withApproval(
        approvals,
        ctx(chat.id),
        "browser_click",
        { info, url: page.url() },
        `Click “Apply” on ${new URL(page.url()).hostname}`,
        act,
        actionKind(page, info),
      );
    expect((await apply(visa([["surname", "Bassi"]]))).text).toContain("queued as #");
    approvals.decide(approvals.list(true)[0]!.id, "approve", { always: true, details: true });
    expect((await apply(visa([["surname", "Bassi"]]))).text).toBe("applied");

    const withPassport = visa([
      ["surname", "Bassi"],
      ["passport", "YA0000153"],
    ]);
    expect(clickNeedsApproval(withPassport[1])).toBeDefined();
    expect((await apply(withPassport)).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.action).toBe("Click “Apply” on evisa.example.org\nIt includes your passport number.");
    expect(card.critical).toBeFalsy();
    expect(card.offersDetails).toBeUndefined();
    expect(card.alwaysLabel).toBe("Always allow sending your passport number to evisa.example.org");
    approvals.decide(card.id, "approve", { always: true });
    expect(approvals.alwaysList().map((a) => a.label)).toContain("Send your passport number to evisa.example.org");

    // From now on it goes without a card, every time; another site, or another detail, still asks.
    expect((await apply(withPassport)).text).toBe("applied");
    expect((await apply(withPassport)).text).toBe("applied");
    expect(
      (
        await apply(
          visa(
            [
              ["surname", "Bassi"],
              ["passport", "YA0000153"],
            ],
            "other.example.org",
          ),
        )
      ).text,
    ).toContain("queued as #");
    expect(
      (
        await apply(
          visa([
            ["surname", "Bassi"],
            ["dob", "1988-04-17"],
          ]),
        )
      ).text,
    ).toContain("queued as #");
    expect(sent).toBe(3);

    // Back to Ask: it asks again.
    approvals.backToAsk("sensitive-send", "passport number → evisa.example.org");
    expect((await apply(withPassport)).text).toContain("queued as #");
  });

  test("a form that wouldn't ask (a search, a next step) asks when it sends one", () => {
    const [, step] = visa([["passport", "YA0000153"]]);
    expect(clickNeedsApproval({ ...step, search: true })).toBeDefined();
    expect(clickNeedsApproval({ ...visa([["city", "Port Sela"]])[1], search: true })).toBeUndefined();
  });

  test("a website's message box: what it holds counts, by a button or Enter", () => {
    const [page, info] = visa([]);
    const chatBox = { ...info, submits: false, name: "Send", boxes: "Here it is: my passport number is YA0000153" };
    expect(clickNeedsApproval(chatBox)).toBeDefined();
    expect(actionKind(page, chatBox).sensitive).toEqual({ what: ["passport number"], to: "evisa.example.org" });
    expect(actionKind(page, { ...chatBox, boxes: "See you at 10" }).sensitive).toBeUndefined();
  });

  test("mail at Always: one with a passport number asks until Always for those recipients", async () => {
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
    const send = (body: string, to = "anna@example.com") =>
      connections.gate(
        ctx(chat.id),
        "imap",
        "send",
        { tool: "mail_send", args: { to: [to], body }, action: `Send email to ${to}` },
        async () => (sent++, { text: "sent" }),
      );
    expect((await send("See you at gate B12 on 2027-01-15.")).text).toBe("sent");
    expect((await send("My passport number is YA0000153.")).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.action).toBe("Send email to anna@example.com\nIt includes your passport number.");
    expect(card.alwaysLabel).toBe("Always allow sending your passport number to anna@example.com");
    approvals.decide(card.id, "approve", { always: true });
    expect((await send("My passport number is YA0000153.")).text).toBe("sent");
    expect((await send("My passport number is YA0000153.", "bob@example.com")).text).toContain("queued as #");
    expect(connections.permission("imap", "send")).toBe("allow");
    expect(sent).toBe(2);
  });

  test("a quiet call (search_everywhere) never queues a card: a read set to Ask says so instead", async () => {
    const { approvals, events, db } = setup();
    const dir = mkdtempSync(join(tmpdir(), "quiet-"));
    const settings = new SettingsFile(join(dir, "settings.json"), join(dir, "no-policy.json"));
    const connections = new Connections({
      settings,
      events,
      approvals,
      accounts: () => [],
      removeAccount: async () => {},
      macAvailable: () => true,
    });
    const chat = new ChatStore(db, events).create("search");
    let read = 0;
    const events_ = () =>
      connections.gate(
        { ...ctx(chat.id), quiet: true },
        "apple_calendar",
        "read_events",
        { tool: "mac_calendar_events", args: {}, action: "Read calendar events" },
        async () => (read++, { text: "events" }),
      );
    connections.setPermission("apple_calendar", "read_events", "ask");
    const asked = await events_();
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain("needs the person's OK");
    expect(approvals.list(true)).toEqual([]);
    connections.setPermission("apple_calendar", "read_events", "allow");
    expect((await events_()).text).toBe("events");
    expect(read).toBe(1);
  });

  test("a message at Always: one with a date of birth asks until Always for that chat", async () => {
    const { approvals, chat } = setup();
    approvals.queue(chat.id, "mac_message_send", "k0", "Send", { kind: "send-imessage", scope: "Anna" });
    approvals.decide(approvals.list(true)[0]!.id, "approve", { always: true });
    let sent = 0;
    const act = async (): Promise<ToolResult> => (sent++, { text: "sent" });
    const message = (text: string) =>
      withApproval(approvals, ctx(chat.id), "mac_message_send", { to: "Anna", text }, `Send a message to Anna:\n${text}`, act, {
        kind: "send-imessage",
        scope: "Anna",
        sensitive: { what: sensitiveKinds(text), to: "Anna" },
      });
    expect((await message("Dinner at 8?")).text).toBe("sent");
    expect((await message("My date of birth is 17 April 1988")).text).toContain("queued as #");
    approvals.decide(approvals.list(true)[0]!.id, "approve", { always: true });
    expect((await message("My date of birth is 17 April 1988")).text).toBe("sent");
    expect(sent).toBe(2);
  });

  test("a message that asks anyway gets one card, with one Always for both", async () => {
    const { approvals, chat } = setup();
    const act = async (): Promise<ToolResult> => ({ text: "sent" });
    const message = () =>
      withApproval(approvals, ctx(chat.id), "mac_message_send", { to: "Anna", t: "dob" }, "Send a message to Anna", act, {
        kind: "send-imessage",
        scope: "Anna",
        sensitive: { what: ["date of birth"], to: "Anna" },
      });
    expect((await message()).text).toContain("queued as #");
    const card = approvals.list(true)[0]!;
    expect(card.alwaysLabel).toBe("Always allow: Send an iMessage to Anna; Send your date of birth to Anna");
    approvals.decide(card.id, "approve", { always: true });
    expect((await message()).text).toBe("sent");
  });
});
