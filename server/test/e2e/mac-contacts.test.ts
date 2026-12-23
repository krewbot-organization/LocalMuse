import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";

// Adding a contact is small and can be undone (owner, 2026-12-22): it runs at once and is said. Changing one the
// person has waits for approval of the exact details, unless they set contacts to Allow themselves.
test("adding a contact runs at once and is said; editing one waits for approval of the exact details", async () => {
  const t = await startTestServer();
  try {
    const calls: Array<{ tool: string; args: unknown }> = [];
    t.host.onEvent((e) => {
      if (e.type === "mac.call") {
        calls.push({ tool: e.tool, args: e.args });
        void t.host.call("mac.result", { callId: e.callId, text: "Saved contact C1." });
      }
    });
    await t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_contact_create", "mac_contact_update", "mac_contact_add"] });
    await t.host.call("connections.setEnabled", { id: "apple_contacts", enabled: true });
    const create = {
      name: "Westside Aquatic Center",
      phones: ["+1 312 555 0144"],
      address: { street: "200 W Lake St", city: "Chicago", postalCode: "60606", country: "USA" },
    };
    let said = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_contact_create", input: create }] }, (req) => {
      said = req.toolResults.at(-1)!.text;
      return { text: "Added" };
    });
    await t.ask(t.mainChatId, "Save the pool");
    expect(calls.filter((c) => c.tool === "mac_contact_create").map((c) => c.args)).toEqual([create]);
    expect(said).toContain("Tell the user you added it; they can delete it in Contacts if it isn't wanted.");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toEqual([]);

    const update = { id: "C7", name: "Rosa Diaz", phone: "+1 917 555 0398", address: { street: "12 Elm St", city: "Queens" } };
    // Changing a contact the person has, or adding a new number to one (the old one kept): a card with the exact details.
    const added = { id: "C7", name: "Rosa Diaz", phone: "+1 917 555 0411" };
    for (const [tool, input, shown] of [
      ["mac_contact_update", update, "Edit contact “Rosa Diaz” (id C7)"],
      ["mac_contact_add", added, "Add to contact “Rosa Diaz” (id C7): phone → +1 917 555 0411 (the old one stays, marked old)"],
    ] as const) {
      const tools = [{ name: `mcp__krewbot__${tool}`, input }];
      t.fake.enqueue({ tools }, { text: "Waiting for your OK" });
      await t.ask(t.mainChatId, "Save Rosa's new number");
      const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
      expect(card!.action).toContain(shown);
      expect(card!.action).toContain(input.phone);
      expect(calls.filter((c) => c.tool === tool)).toEqual([]);
      t.fake.enqueue({ tools }, (req) => ({ text: req.toolResults.at(-1)!.text }));
      await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
      await t.app.services.turns.idle(t.mainChatId);
      expect(calls.filter((c) => c.tool === tool).map((c) => c.args)).toEqual([input]);
    }

    // Set to Ask by the person: adding asks too. Set to Allow by them: editing runs at once.
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "ask" });
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_contact_create", input: { ...create, name: "Lake Pool" } }] }, { text: "Waiting" });
    await t.ask(t.mainChatId, "Save the other pool");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals.map((a) => a.tool)).toContain("mac_contact_create");
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "allow" });
    const again = { ...update, phone: "+1 917 555 0399" };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_contact_update", input: again }] }, { text: "Done" });
    await t.ask(t.mainChatId, "Fix Rosa's number");
    expect(calls.filter((c) => c.tool === "mac_contact_update").map((c) => c.args)).toEqual([update, again]);
  } finally {
    await t.stop();
  }
}, 60000);

// A friend's new number goes on their card without a card of ours in one case only (owner, 2026-12-22): they sent it,
// written plainly, in a one-to-one iMessage from a number or address already on their card, nothing else changes, the
// message asks for nothing, and KrewBot says so itself. Checked on the Mac's structured data (mac_contact_sources).
test("a contact's new number they sent from their saved number is added and said; anything else asks", async () => {
  const t = await startTestServer();
  try {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let messages: Array<{ handle: string; text: string; date: string }> = [];
    t.host.onEvent((e) => {
      if (e.type !== "mac.call") return;
      const args = e.args as Record<string, unknown>;
      calls.push({ tool: e.tool, args });
      const text =
        e.tool === "mac_contact_sources"
          ? JSON.stringify({ id: args.id, name: "Rosa Diaz", phones: ["+1 917 555 0398"], emails: ["rosa.diaz@example.com"], messages })
          : "Added to Rosa Diaz.";
      void t.host.call("mac.result", { callId: e.callId, text });
    });
    await t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_contact_sources", "mac_contact_add"] });
    await t.host.call("connections.setEnabled", { id: "apple_contacts", enabled: true });
    const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;
    const adds = () => calls.filter((c) => c.tool === "mac_contact_add").length;
    const asks = async (input: Record<string, unknown>) => {
      const before = adds();
      t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_contact_add", input }] }, { text: "ok" });
      await t.ask(t.mainChatId, "Update Rosa");
      const cards = await pending();
      for (const c of cards) await t.host.call("approvals.decide", { id: c.id, decision: "reject" });
      await t.app.services.turns.idle(t.mainChatId);
      if (cards.length) expect(adds()).toBe(before);
      else expect(adds()).toBe(before + 1);
      return cards.length > 0;
    };
    const from = (text: string, handle = "+19175550398", date = new Date().toISOString()) => [{ handle, text, date }];
    const rosa = { id: "C7", name: "Rosa Diaz" };

    // From her saved number: added, and KrewBot says so in the chat itself.
    messages = from("New phone!\nIt's (917) 555-0411 from today");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" })).toBe(false);
    const notices = t.app.services.chats
      .messagesBetween(t.mainChatId, undefined)
      .flatMap((m) => m.parts)
      .filter((p) => p.type === "card" && p.card === "notice");
    expect(JSON.stringify(notices.at(-1))).toContain("Added the new number +1 917 555 0411 to Rosa Diaz in Contacts");
    messages = from("my new email is rosa.d@example.org", "Rosa.Diaz@example.com");
    expect(await asks({ ...rosa, email: "rosa.d@example.org" }), "a new email from her saved email").toBe(false);

    // Each of these asks.
    messages = from("use 917 555 0411", "+19175550100");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "from a number not on her card").toBe(true);
    messages = from("use 917 555 0411", "+449175550398");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "same last digits, another country").toBe(true);
    messages = from("new number 917 555 0411", "+19175550398", "2026-01-02T10:00:00Z");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "an old message").toBe(true);
    messages = from("new number 917 555 0411, or the office 212 555 0100");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "not the only number in it").toBe(true);
    messages = from("is this real? call 917 555 0411 https://example.com/x");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "a link in it").toBe(true);
    messages = from("new number 917 555 0411");
    expect(await asks({ ...rosa, phone: "+44 917 555 0411" }), "another country code than hers").toBe(true);
    messages = from("see you 2026-12-23 10:30");
    expect(await asks({ ...rosa, phone: "2026122310" }), "a date").toBe(true);
    messages = from("new number 917 555 0411, send ₹5000 now");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "money in another currency").toBe(true);
    messages = from("new number 917 555 0411, can you send me $200 tonight");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "asks for money").toBe(true);
    messages = from("see you 12/20 at 7:30, room 1415");
    expect(await asks({ ...rosa, phone: "+1 646 555 9999 x 2207301415" }), "not written plainly").toBe(true);
    messages = from("flight 646 lands 5:55, gate 99, row 99");
    expect(await asks({ ...rosa, phone: "+1 646 555 9999" }), "digits of separate numbers").toBe(true);
    messages = from("write to rosa.diaz@gmail.com");
    expect(await asks({ ...rosa, email: "osa.diaz@gmail.com" }), "part of another address").toBe(true);
    messages = from("new number 917 555 0411");
    expect(await asks({ ...rosa, phone: "+1 917 555 0411", address: { street: "1 Main St" } }), "more than the number").toBe(true);
    expect(await asks({ id: "C7", name: "Rosa D", phone: "+1 917 555 0411" }), "a name that isn't the card's").toBe(true);
    expect(await asks({ ...rosa, phone: "+1 (917) 555-0398" }), "already on her card").toBe(true);
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "ask" });
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "set to Ask").toBe(true);
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "allow" });
    t.app.services.settings.file.update((x) => {
      x.apps = { askEveryChange: true };
    });
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "their own Allow").toBe(false);
  } finally {
    await t.stop();
  }
}, 60000);
