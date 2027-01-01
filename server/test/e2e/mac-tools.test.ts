// Mac tools and cookie import (design §13, §14, decisions of 2026-11-07) end to end: the real server and
// Claude engine with a scripted model; the Mac app is played by a client that registers and answers
// mac.call events the way the app does.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { CardPart } from "../../src/chats/cards.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const site = Bun.serve({
  port: 0,
  fetch: (req) => {
    const user = /session=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    return new Response(`<!doctype html><title>Site</title><h1>${user ? `Welcome ${user}` : "Not logged in"}</h1>`, {
      headers: { "content-type": "text/html" },
    });
  },
});

let t: TestServer;
const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
let off: (() => void) | undefined;
/** The event the Mac has, as it describes one by its id. */
let macEvent: Record<string, unknown> = {};
/** The Mac's next call of this tool stops for a macOS permission (`needs`). */
let needsOnce: { tool: string; needs: "screen-recording" | "calendars" } | undefined;

beforeAll(async () => {
  // The import journey opens a real local page, using the test browser.
  t = await startTestServer({ allowBrowser: true });
}, 30_000);
afterAll(async () => {
  off?.();
  await t?.stop();
  site.stop(true);
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

/** Plays the Mac app: answers each mac.call. */
/** A group chat the fake Mac knows. */
const GROUP = "iMessage;+;chat190981522331547618";

function actAsMac() {
  if (off) return;
  off = t.host.onEvent((e) => {
    if (e.type !== "mac.call") return;
    calls.push({ tool: e.tool, args: e.args });
    if (needsOnce?.tool === e.tool) {
      const needs = needsOnce.needs;
      needsOnce = undefined;
      return void t.host.call("mac.result", { callId: e.callId, text: "needs it", isError: true, needs });
    }
    const text =
      e.tool === "mac_calendar_events" && e.args.id
        ? JSON.stringify(macEvent)
        : e.tool === "mac_contacts_search"
          ? `Lee Park <lee@example.com> (matched “${e.args.query}”)`
          : e.tool === "mac_calendar_create"
            ? `Added “${String(e.args.title)}” to ${e.args.calendar === "Shared" ? "Fam (id E1).\nShared" : "Home"} on 2027-02-18T09:00:00-05:00 (id ${String(e.args.title).startsWith("Fake") || e.args.calendar === "Shared" ? "E8" : "E7"}).`
            : e.tool === "mac_spotlight"
              ? `${t.home}/Documents/invoice.pdf\n${t.home}/Library/Mail/invoice.emlx\n${t.home}/Downloads/invoice-2.pdf\n/Users/Shared/Documents/invoice-s.pdf\n/Users/someoneelse/Documents/x.pdf\n${t.home}/Desktop/invoice-3.pdf`
              : e.tool === "mac_messages_chats"
                ? e.args.chat === GROUP
                  ? `Sconfi (group: Ann Rossi <+15550101>, bo@example.com) [${GROUP}], last 2026-11-26 10:00`
                  : "No chats."
                : `ran ${e.tool}`;
    void t.host.call("mac.result", { callId: e.callId, text });
  });
}

describe("Mac tools", () => {
  test("with no Mac connected, the tools say the Mac isn't connected", async () => {
    t.fake.enqueue({ tools: [tool("mac_calendar_events", { from: "2026-11-07T00:00:00Z", to: "2026-11-08T00:00:00Z" })] }, (req) => ({
      text: lastResult(req),
    }));
    expect(textOf(await t.ask(t.mainChatId, "what's on today?"))).toContain("Your Mac isn't connected");
  }, 60_000);

  test("the Mac app runs them: the call and its arguments go to the Mac, the answer to the agent", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_calendar_events", "mac_clipboard_write"] });
    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Lee" })] }, (req) => ({ text: lastResult(req) }));
    const reply = await t.ask(t.mainChatId, "find Lee");
    // It says which Mac ran it (security #15).
    expect(textOf(reply)).toMatch(/^Lee Park <lee@example.com> \(matched “Lee”\)\n\(Ran on .+\.\)$/);
    // The tool row shows the tool's own title, not its name.
    expect(reply.parts.find((p) => p.type === "tool")).toMatchObject({
      name: "Search Contacts",
      rawName: "mcp__krewbot__mac_contacts_search",
    });
    expect(calls.at(-1)).toEqual({ tool: "mac_contacts_search", args: { query: "Lee" } });
  }, 60_000);

  test('"Not now" declines a request card for good, and the agent hears it once', async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_contacts_search"] });
    t.fake.enqueue({ tools: [tool("mac_request_access", { kind: "messages", reason: "To read your texts" })] }, () => ({ text: "Asked." }));
    await t.ask(t.mainChatId, "read my texts");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "mac_access"),
    )!;

    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain('The user said "not now" to allowing that on their Mac');
      return { text: "Okay, maybe later." };
    });
    const { message } = await t.host.call("cards.decline", { messageId: card.id });
    expect(message.parts[0]).toMatchObject({ done: true, declined: true });
    await t.app.services.turns.idle(t.mainChatId);
    // The note to the agent isn't shown; the card stays declined on every device.
    const listed = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
    expect(listed.some((m) => textOf(m).includes("not now"))).toBe(false);
    expect(listed.find((m) => m.id === card.id)!.parts[0]).toMatchObject({ done: true, declined: true });
    await expect(t.host.call("cards.decline", { messageId: card.id })).rejects.toThrow("already done");
    // Only request cards can be declined.
    const reply = listed.findLast((m) => m.author === "agent")!;
    await expect(t.host.call("cards.decline", { messageId: reply.id })).rejects.toThrow("isn't a request card");
  }, 60_000);

  test("Messages is off until the user turns it on from the access card; sending asks", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_contacts_search"] });
    t.fake.enqueue(
      {
        tools: [
          tool("mac_messages_search", { contact: "Lee" }),
          tool("mac_request_access", { kind: "messages", reason: "To find Lee's address" }),
        ],
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const text = textOf(await t.ask(t.mainChatId, "what did Lee text me?"));
    expect(text).toContain("Messages is off");
    expect(text).toContain("A card asking to turn on Messages");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "mac_access"),
    )!;
    expect(card.parts[0]).toEqual({ type: "card", card: "mac_access", access: { kind: "messages", reason: "To find Lee's address" } });

    // The Mac app turns it on (Full Disk Access granted) and re-registers in answer to the card.
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain("The user turned on Messages");
        return {
          tools: [tool("mac_messages_search", { contact: "Lee" }), tool("mac_message_send", { to: "+15550100", text: "On my way" })],
        };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n")[0]).join("\n") }),
    );
    const resumed = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("queued as #"),
      60_000,
    );
    await t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_messages_search", "mac_message_send"], messageId: card.id });
    const reply = textOf(((await resumed) as { message: Parameters<typeof textOf>[0] }).message);
    await t.app.services.turns.idle(t.mainChatId);
    expect(reply).toContain("ran mac_messages_search");
    expect(calls.map((c) => c.tool)).not.toContain("mac_message_send");
    const after = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.find((m) => m.id === card.id)!;
    expect(after.parts[0]).toMatchObject({ done: true });

    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_message_send")!;
    expect(pending.action).toBe("Send a message to +15550100:\nOn my way");
    t.fake.enqueue({ tools: [tool("mac_message_send", { to: "+15550100", text: "On my way" })] }, (req) => ({ text: lastResult(req) }));
    const sent = t.host.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("ran mac_message_send\n(Ran on "),
      60_000,
    );
    await t.host.call("approvals.decide", { id: pending.id, decision: "approve" });
    await sent;
    await t.app.services.turns.idle(t.mainChatId);
    expect(calls.filter((c) => c.tool === "mac_message_send").at(-1)).toEqual({
      tool: "mac_message_send",
      args: { to: "+15550100", text: "On my way" },
    });
    // The sent text is followed for replies: its chat is looked up on the Mac.
    expect(t.app.services.follows.list(t.mainChatId).map((f) => [f.kind, f.target])).toEqual([["text", "+15550100"]]);
  }, 90_000);

  test("a group send: its card names the group and every member, and needs exactly one of to or chat", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_messages_search", "mac_messages_chats", "mac_message_send"] });
    const chat = GROUP;
    t.fake.enqueue(
      { tools: [tool("mac_message_send", { to: "+15550100", chat, text: "Recap" }), tool("mac_message_send", { chat, text: "Recap" })] },
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n")[0]).join("\n") }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "send the recap to Sconfi"));
    expect(reply).toContain("Give exactly one of `to`");
    expect(reply).toContain("queued as #");
    expect(calls.at(-1)).toEqual({ tool: "mac_messages_chats", args: { chat, limit: 10 } }); // read for the card; nothing sent
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find(
      (a) => a.tool === "mac_message_send" && a.action.includes("Sconfi"),
    )!;
    expect(pending.action).toBe("Send a message to Sconfi (group: Ann Rossi <+15550101>, bo@example.com):\nRecap");
    await t.host.call("approvals.decide", { id: pending.id, decision: "reject" });
  }, 90_000);

  test("a chat id passed back as it's listed, in its brackets, is the same chat: the same card and Always; a wrong one is still refused", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_messages_search", "mac_messages_chats", "mac_message_send"] });
    const cards: Array<{ action: string; kind?: string; scope?: string }> = [];
    for (const chat of [GROUP, `[${GROUP}]`, ` [ ${GROUP} ] `]) {
      t.fake.reset();
      t.fake.enqueue({ tools: [tool("mac_message_send", { chat, text: "Recap" })] }, (req) => ({ text: lastResult(req) }));
      expect(textOf(await t.ask(t.mainChatId, "send the recap"))).toContain("queued as #");
      expect(calls.at(-1)).toEqual({ tool: "mac_messages_chats", args: { chat: GROUP, limit: 10 } });
      const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_message_send")!;
      cards.push({ action: pending.action, kind: pending.kind, scope: pending.scope });
      await t.host.call("approvals.decide", { id: pending.id, decision: "reject" });
      await t.app.services.turns.idle(t.mainChatId);
    }
    expect(cards[0]!.scope).toBe(`Sconfi (group: Ann Rossi <+15550101>, bo@example.com) [${GROUP}]`);
    expect(cards[1]).toEqual(cards[0]!);
    expect(cards[2]).toEqual(cards[0]!);

    const sends = () => calls.filter((c) => c.tool === "mac_message_send").length;
    const before = sends();
    for (const chat of ["[iMessage;+;chat999]", "iMessage;+;chat999", `[[${GROUP}]]`, `[${GROUP}`]) {
      t.fake.reset();
      t.fake.enqueue({ tools: [tool("mac_message_send", { chat, text: "Recap" })] }, (req) => ({ text: lastResult(req) }));
      expect(textOf(await t.ask(t.mainChatId, "send the recap"))).toContain("on the Mac: find it with mac_messages_chats");
    }
    expect(sends()).toBe(before);
  }, 120_000);

  test("a screenshot, the clipboard and Spotlight over the whole Mac ask first; Always lets the next one through", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_window_screenshot", "mac_clipboard_read", "mac_spotlight"] });
    for (const [name, args, kind] of [
      ["mac_window_screenshot", {}, "mac-screenshot"],
      ["mac_clipboard_read", {}, "mac-clipboard"],
      ["mac_spotlight", { query: "invoice", limit: 5, everywhere: true }, "mac-spotlight"],
    ] as const) {
      const before = calls.length;
      t.fake.enqueue({ tools: [tool(name, args)] }, (req) => ({ text: lastResult(req) }));
      expect(textOf(await t.ask(t.mainChatId, `use ${name}`))).toContain("needs the user's approval");
      expect(calls.length).toBe(before);
      const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === name)!;
      expect(pending).toMatchObject({ kind, offersAlways: true });
      await t.host.call("approvals.decide", { id: pending.id, decision: "approve", always: true });
      await t.app.services.turns.idle(t.mainChatId);
      t.fake.reset();
      t.fake.enqueue({ tools: [tool(name, args)] }, (req) => ({ text: lastResult(req) }));
      expect(textOf(await t.ask(t.mainChatId, `use ${name} again`))).toContain(
        name === "mac_spotlight" ? `${t.home}/Library` : `ran ${name}`,
      );
    }
    for (const a of (await t.host.call("always.list", {})).always.filter((x) => x.kind === "mac-spotlight"))
      await t.host.call("always.backToAsk", { kind: a.kind, scope: a.scope });
  }, 120_000);

  // Searching the person's own folders asked every time (owner, 2026-12-22: reading their files never asks).
  test("Spotlight searches ~/Documents, ~/Desktop and ~/Downloads without a card; set back to Ask, it asks", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_spotlight"] });
    t.fake.reset();
    const before = calls.length;
    t.fake.enqueue({ tools: [tool("mac_spotlight", { query: "invoice", limit: 5 })] }, (req) => ({ text: lastResult(req) }));
    const found = textOf(await t.ask(t.mainChatId, "find my invoice"));
    expect(found).toStartWith(
      // This Mac's own home only, even outside /Users; neither the shared folder nor another account's home.
      `${t.home}/Documents/invoice.pdf\n${t.home}/Downloads/invoice-2.pdf\n${t.home}/Desktop/invoice-3.pdf\n(Searched ~/Documents, ~/Desktop, ~/Downloads;`,
    );
    expect(found).toContain("everywhere: true");
    // Nothing about matches elsewhere, not even that there are some (an older Mac app searched the whole Mac).
    expect(found).not.toContain("Library");
    expect(found).not.toContain("elsewhere");
    expect(found).not.toContain("someoneelse");
    expect(calls.slice(before)).toEqual([
      { tool: "mac_spotlight", args: { query: "invoice", limit: 100, onlyIn: ["~/Documents", "~/Desktop", "~/Downloads"] } },
    ]);
    // One folder back to Ask: it's left out of the search; all three, and the card is back.
    await t.host.call("always.backToAsk", { kind: "read-files", scope: "~/Downloads" });
    t.fake.enqueue({ tools: [tool("mac_spotlight", { query: "invoice" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "find it again"))).toStartWith(
      `${t.home}/Documents/invoice.pdf\n${t.home}/Desktop/invoice-3.pdf\n(Searched ~/Documents, ~/Desktop;`,
    );
    for (const scope of ["~/Documents", "~/Desktop"]) await t.host.call("always.backToAsk", { kind: "read-files", scope });
    t.fake.enqueue({ tools: [tool("mac_spotlight", { query: "invoice" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "and again"))).toContain("needs the user's approval");
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_spotlight")!;
    await t.host.call("approvals.decide", { id: card.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
  }, 120_000);

  test("a reminder is rescheduled in place; a note edit asks first (Always offered) and needs append or body", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_reminder_update", "mac_note_edit", "mac_notes_search"] });
    t.fake.enqueue({ tools: [tool("mac_reminder_update", { id: "R1", due: "2027-02-17T10:00:00+01:00" })] }, (req) => ({
      text: lastResult(req),
    }));
    expect(textOf(await t.ask(t.mainChatId, "move the hive reminder to the 17th"))).toStartWith("ran mac_reminder_update");
    expect(calls.at(-1)).toEqual({ tool: "mac_reminder_update", args: { id: "R1", due: "2027-02-17T10:00:00+01:00" } });

    t.fake.reset();
    const before = calls.length;
    t.fake.enqueue({ tools: [tool("mac_note_edit", { id: "N1", append: "x", body: "y" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "fix the note"))).toContain("Give exactly one of `append`");
    expect(calls.length).toBe(before);

    t.fake.reset();
    t.fake.enqueue({ tools: [tool("mac_note_edit", { id: "N1", append: "- beeswax" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "add beeswax to the list note"))).toContain("needs the user's approval");
    expect(calls.length).toBe(before);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_note_edit")!;
    expect(pending).toMatchObject({ kind: "mac-note-edit", offersAlways: true });
    // Approved: KrewBot tells the agent to do it now, and the same call runs on the Mac.
    t.fake.reset();
    t.fake.enqueue({ tools: [tool("mac_note_edit", { id: "N1", append: "- beeswax" })] }, (req) => ({ text: lastResult(req) }));
    await t.host.call("approvals.decide", { id: pending.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(calls.at(-1)).toEqual({ tool: "mac_note_edit", args: { id: "N1", append: "- beeswax" } });
  }, 120_000);

  // Changing an event on a Mac calendar had no tool: runs copied it and couldn't delete the old one.
  test("a Mac calendar event is changed or deleted by its id; one with other people asks first, saying which and who", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_calendar_events", "mac_calendar_update", "mac_calendar_delete"] });
    const own = {
      title: "Violin lesson",
      start: "2027-02-17T10:00:00-05:00",
      end: "2027-02-17T11:00:00-05:00",
      allDay: false,
      calendar: "Work",
      repeats: false,
      guests: [] as string[],
    };
    const ask = async (name: string, input: Record<string, unknown>) => {
      t.fake.reset();
      t.fake.enqueue({ tools: [tool(name, input)] }, (req) => ({ text: lastResult(req) }));
      return textOf(await t.ask(t.mainChatId, "please", { timeZone: "America/New_York" }));
    };
    macEvent = own;
    const moved = await ask("mac_calendar_update", { id: "E1", start: "2027-02-17T11:00" });
    expect(moved).toStartWith("ran mac_calendar_update");
    // Changed without a card, it's said, with what it was.
    expect(moved).toContain("it was “Violin lesson”, 2027-02-17T10:00:00-05:00 – 2027-02-17T11:00:00-05:00, in Work before");
    // The local time is the user's (winter: five hours behind).
    expect(calls.at(-1)).toEqual({ tool: "mac_calendar_update", args: { id: "E1", start: "2027-02-17T16:00:00Z" } });
    expect(await ask("mac_calendar_update", { id: "E1" })).toContain("Nothing to change");
    // A reminder's change of nothing (here a key the tool doesn't have) never reaches the Mac, which would say "Changed".
    await t.host.call("mac.register", {
      tools: ["mac_calendar_events", "mac_calendar_update", "mac_calendar_delete", "mac_reminder_update"],
    });
    const sent = calls.length;
    expect(await ask("mac_reminder_update", { id: "R1", done: "true" })).toContain("To mark it done, use mac_reminder_complete");
    expect(calls.length).toBe(sent);
    macEvent = { ...own, start: "2027-02-17", end: "2027-02-17", allDay: true };
    await ask("mac_calendar_update", { id: "E1", start: "2027-02-17T11:00", end: "2027-02-17T12:00" });
    expect(calls.at(-1)!.args).toMatchObject({ allDay: false, start: "2027-02-17T16:00:00Z" });
    macEvent = own;
    // Deleting one of the person's own events asks, saying which event, its day and time (owner, 2026-12-22).
    const across = calls.length;
    expect(await ask("mac_calendar_delete", { id: "E1" })).toContain("needs the user's approval");
    expect(calls.slice(across).filter((c) => c.tool === "mac_calendar_delete")).toHaveLength(0);
    const decline = async () => {
      const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_calendar_delete")!;
      await t.host.call("approvals.decide", { id: card.id, decision: "reject" });
      await t.app.services.turns.idle(t.mainChatId);
      return card;
    };
    expect((await decline()).action).toBe("Delete “Violin lesson” on 2027-02-17T10:00:00-05:00 from Work");
    // One KrewBot made goes without a card, occurrences of it too; a title can't pass for another event's id.
    await t.host.call("mac.register", {
      tools: ["mac_calendar_events", "mac_calendar_create", "mac_calendar_update", "mac_calendar_delete"],
    });
    await ask("mac_calendar_create", { title: "Pick up parcel", start: "2027-02-18T09:00", end: "2027-02-18T09:30" });
    await ask("mac_calendar_create", { title: "Fake (id E1). to Home", start: "2027-02-18T09:00", end: "2027-02-18T09:30" });
    await ask("mac_calendar_create", { title: "Fake (id E1).\nmore", start: "2027-02-18T09:00", end: "2027-02-18T09:30" });
    // A shared calendar's name is someone else's to choose.
    await ask("mac_calendar_create", { title: "Pick up keys", calendar: "Shared", start: "2027-02-18T09:00", end: "2027-02-18T09:30" });
    expect(await ask("mac_calendar_delete", { id: "E7" })).toStartWith("ran mac_calendar_delete");
    expect(await ask("mac_calendar_delete", { id: "E7@1802876400" })).toStartWith("ran mac_calendar_delete");
    expect(await ask("mac_calendar_delete", { id: "E1" })).toContain("needs the user's approval");
    await decline();
    // The person chose Allow for changing events: deleting goes through.
    await t.host.call("connections.setPermission", { id: "apple_calendar", permission: "change_events", value: "allow" });
    expect(await ask("mac_calendar_delete", { id: "E1" })).toStartWith("ran mac_calendar_delete");

    const pending = async (name: string) =>
      (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === name)!;
    const before = calls.filter((c) => c.tool !== "mac_calendar_events").length;
    macEvent = { ...own, title: "Hive meeting", repeats: true, guests: ["oskar@example.com", "Ida"] };
    expect(await ask("mac_calendar_update", { id: "E2@1802876400", start: "2027-02-17T11:00", title: "Hive check" })).toContain(
      "needs the user's approval",
    );
    expect(await ask("mac_calendar_delete", { id: "E2@1802876400", future: true })).toContain("needs the user's approval");
    expect(calls.filter((c) => c.tool !== "mac_calendar_events")).toHaveLength(before);
    expect(await pending("mac_calendar_update")).toMatchObject({
      kind: "invite",
      action:
        "Change “Hive meeting” on 2027-02-17T10:00:00-05:00 in Work, this one only (notifies oskar@example.com, Ida): time → 2027-02-17T11:00 · title → Hive check",
    });
    const del = await pending("mac_calendar_delete");
    expect(del.action).toBe(
      "Delete “Hive meeting” on 2027-02-17T10:00:00-05:00 from Work, this one and every later one (notifies oskar@example.com, Ida)",
    );
    t.fake.reset();
    t.fake.enqueue({ tools: [tool("mac_calendar_delete", { id: "E2@1802876400", future: true })] }, (req) => ({ text: lastResult(req) }));
    await t.host.call("approvals.decide", { id: del.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(calls.at(-1)).toEqual({ tool: "mac_calendar_delete", args: { id: "E2@1802876400", future: true } });

    // An older Mac app doesn't list them.
    await t.host.call("mac.register", { tools: ["mac_calendar_events"] });
    expect(await ask("mac_calendar_delete", { id: "E1" })).toContain("too old for this");
  }, 120_000);

  test("search_everywhere asks for no macOS permission: a source that needs one is named as not searched", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_notes_search", "mac_calendar_events"] });
    const chatId = (await t.host.call("chats.create", { title: "everywhere" })).chat.id;
    needsOnce = { tool: "mac_calendar_events", needs: "calendars" };
    t.fake.enqueue({ tools: [tool("search_everywhere", { query: "boiler service" })] }, (req) => ({ text: lastResult(req) }));
    const text = textOf(await t.ask(chatId, "when is the boiler service?"));
    expect(text).toContain("## Notes\nran mac_notes_search");
    expect(text).toContain("Apple Calendar (Read Apple Calendar: macOS needs your OK on your Mac first. (not asked");
    expect(calls.filter((c) => c.tool === "mac_notes_search").at(-1)!.args.query).toBe("service");
    const cards = (await t.host.call("messages.list", { chatId })).messages.flatMap((m) => m.parts.filter((p) => p.type === "card"));
    expect(cards).toEqual([]);
  }, 60_000);

  test("a Mac app too old for a newer tool says to update it", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_reminders_list"] });
    t.fake.reset();
    t.fake.enqueue({ tools: [tool("mac_reminder_update", { id: "R1", title: "Hive" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "rename it"))).toContain("too old for this");
  }, 60_000);

  test("an approved call that stops for a macOS permission stays approved: the retry runs without asking again", async () => {
    actAsMac();
    await t.host.call("mac.register", { tools: ["mac_window_screenshot"] });
    // Asks again (an earlier test set it to Always).
    for (const a of (await t.host.call("always.list", {})).always.filter((x) => x.kind === "mac-screenshot"))
      await t.host.call("always.backToAsk", { kind: a.kind, scope: a.scope });
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", { window: "Safari" })] }, (req) => ({ text: lastResult(req) }));
    await t.ask(t.mainChatId, "screenshot Safari");
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_window_screenshot")!;
    needsOnce = { tool: "mac_window_screenshot", needs: "screen-recording" };
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", { window: "Safari" })] }, (req) => ({ text: lastResult(req) }));
    await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect((await t.host.call("approvals.list", {})).approvals.find((a) => a.id === card.id)!.status).toBe("approved");
    // Allowed on the Mac: the agent's retry runs on that approval.
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", { window: "Safari" })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "it's on now"))).toStartWith("ran mac_window_screenshot");
    expect((await t.host.call("approvals.list", {})).approvals.find((a) => a.id === card.id)!.status).toBe("used");
  }, 60_000);

  test("only a Mac can run Mac tools or import cookies", async () => {
    const { link } = await t.host.call("pairing.create", {});
    const payload = JSON.parse(Buffer.from(new URL(link).searchParams.get("d")!, "base64url").toString());
    const { pairDevice } = await import("../../src/client/client.ts");
    const phone = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, payload.code, "Test iPhone", "iphone")).token);
    await expect(phone.call("mac.register", { tools: ["mac_clipboard_read"] })).rejects.toThrow("Only the Mac app");
    await expect(phone.call("browser.importCookies", { browser: "chrome", cookies: [] })).rejects.toThrow("imported by the Mac app");
    phone.close();
  });

  test("a Mac that doesn't answer times out with a message for the agent; a dropped Mac fails its calls", async () => {
    const bridge = new MacBridge(100);
    bridge.register("c1", ["mac_clipboard_read"], () => {});
    expect((await bridge.call("mac_clipboard_read", {})).text).toContain("Try again in a moment");
    // Something that changes things may still happen: the agent is told not to retry blindly.
    bridge.register("c1", ["mac_message_send"], () => {});
    expect((await bridge.call("mac_message_send", {}, true)).text).toContain("don't call it again");
    bridge.register("c1", ["mac_clipboard_read"], () => {});
    const call = bridge.call("mac_clipboard_read", {});
    bridge.unregister("c1");
    expect(await call).toEqual({ text: "Your Mac disconnected before answering.", isError: true });
    expect(bridge.result("c1", "nope", { text: "x" })).toBe(false);
  });
});

describe("cookie import", () => {
  test("with the user's own Chrome there's nothing to import: no card, and the agent is told why", async () => {
    await t.host.call("settings.setBrowser", { engine: "your-chrome" });
    try {
      const before = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
      t.fake.enqueue(
        { tools: [tool("browser_import_cookies", { from: "chrome", site: "linkedin.com", reason: "To see your profile" })] },
        (req) => ({ text: lastResult(req) }),
      );
      expect(textOf(await t.ask(t.mainChatId, "open my linkedin"))).toContain("No import needed: the browser is the user's own Chrome");
      const after = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.slice(before);
      expect(after.some((m) => m.parts.some((p) => p.type === "card" && p.card === "cookie_import"))).toBe(false);
    } finally {
      await t.host.call("settings.setBrowser", { engine: "chrome" });
    }
  });

  test("the agent asks with a card; the Mac imports; the agent gets a count and the browser is logged in", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_import_cookies", { from: "chrome", site: "https://www.127.0.0.1/", reason: "To see your account" })] },
      (req) => ({ text: lastResult(req) }),
    );
    expect(textOf(await t.ask(t.mainChatId, "check my account"))).toContain("import 127.0.0.1 cookies from chrome");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "cookie_import"),
    )!;
    expect(card.parts[0]).toEqual({
      type: "card",
      card: "cookie_import",
      cookies: { browser: "chrome", site: "127.0.0.1", reason: "To see your account" },
    });

    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain("The user imported 1 cookies from chrome for 127.0.0.1");
        return { tools: [tool("browser_open", { url: `http://127.0.0.1:${site.port}/` })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const resumed = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Welcome lee"),
      60_000,
    );
    const cookie = { domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Lax" as const };
    const { imported, message } = await t.host.call("browser.importCookies", {
      messageId: card.id,
      browser: "chrome",
      site: "127.0.0.1",
      cookies: [
        { ...cookie, name: "session", value: "lee", expires: Date.now() / 1000 + 3600 },
        { ...cookie, name: "old", value: "x", expires: 1000 }, // expired: dropped
      ],
    });
    expect(imported).toBe(1);
    expect(message?.parts[0]).toMatchObject({ done: true, cookies: { imported: 1 } });
    await resumed;
    await t.app.services.turns.idle(t.mainChatId);
    await expect(t.host.call("browser.importCookies", { messageId: card.id, browser: "chrome", cookies: [] })).rejects.toThrow(
      /already done/,
    );
    for (const b of (await t.host.call("browsers.list", {})).browsers) await t.host.call("browser.close", { id: b.id });
  }, 90_000);
});

test("permission cards asked together all stay answerable; a new message from the user skips them (QA 2026-11-28)", async () => {
  const chatId = (await t.host.call("chats.create", { title: "cards" })).chat.id;
  const cards = async () =>
    (await t.host.call("messages.list", { chatId })).messages.flatMap((m) =>
      m.parts.filter((p): p is CardPart => p.type === "card" && p.card === "mac_access"),
    );
  t.app.services.macAccess.ask(chatId, "calendars", "To read your calendar");
  t.app.services.macAccess.ask(chatId, "reminders", "To list your reminders");
  expect((await cards()).map((c) => [c.access?.kind, c.done ?? false])).toEqual([
    ["calendars", false],
    ["reminders", false],
  ]);
  t.fake.enqueue(() => ({ text: "ok" }));
  await t.ask(chatId, "never mind");
  expect((await cards()).every((c) => c.done && c.skipped)).toBe(true);
}, 60_000);
