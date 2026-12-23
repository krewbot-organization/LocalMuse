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

// A friend's new number goes on their card without a card of ours in one case only (owner, 2026-12-22): they sent it
// from a number or address already on their card, nothing else changes, the message asks for nothing, and it's said.
test("a contact's new number they sent from their saved number is added and said; anything else asks", async () => {
  const t = await startTestServer();
  try {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let messages: Record<string, string> = {};
    t.host.onEvent((e) => {
      if (e.type !== "mac.call") return;
      const args = e.args as Record<string, unknown>;
      calls.push({ tool: e.tool, args });
      const text =
        e.tool === "mac_contacts_search"
          ? "- Rosa Diaz · rosa@example.com · +1 917 555 0398 · +1 917 555 0100 (old) · id: C7\n- Rosa Diaz · +1 212 555 0777 · id: C8"
          : e.tool === "mac_messages_search"
            ? (messages[String(args.contact)] ?? "No messages found.")
            : "Added to Rosa Diaz.";
      void t.host.call("mac.result", { callId: e.callId, text });
    });
    await t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_messages_search", "mac_contact_add"] });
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
      return cards.length > 0;
    };
    const row = (who: string, text: string) => `2026-12-20T10:00:00-05:00 with Rosa Diaz [chat1] ${who}: ${text}`;
    const rosa = { id: "C7", name: "Rosa Diaz" };

    // From her saved number: added, and said.
    messages = { "+1 917 555 0398": [row("me", "hi"), row("Rosa Diaz", "New phone!\nIt's (917) 555-0411 from today")].join("\n") };
    let said = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_contact_add", input: { ...rosa, phone: "+1 917 555 0411" } }] }, (req) => {
      said = req.toolResults.at(-1)!.text;
      return { text: "Added" };
    });
    await t.ask(t.mainChatId, "Rosa has a new number");
    expect(await pending()).toEqual([]);
    expect(adds()).toBe(1);
    expect(said).toContain("Added without a card");
    expect(said).toContain("tell the user what you added");

    // Each of these asks.
    messages = { "+1 917 555 0100": row("Rosa Diaz", "use 917 555 0411") };
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "only from her old number").toBe(true);
    messages = { "+1 917 555 0398": row("me", "is your new one 917 555 0411?") };
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "only in the person's own message").toBe(true);
    messages = { "+1 917 555 0398": row("Rosa Diaz", "new number 917 555 0411, can you send $200, it's urgent") };
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "asks for money").toBe(true);
    messages = { "+1 917 555 0398": row("Rosa Diaz", "new number 917 555 0411") };
    expect(await asks({ ...rosa, phone: "+1 917 555 0411", address: { street: "1 Main St" } }), "more than the number").toBe(true);
    expect(await asks({ id: "C8", name: "Rosa Diaz", phone: "+1 917 555 0411" }), "another contact's card").toBe(true);
    expect(await asks({ ...rosa, phone: "+1 917 555 0398" }), "already on her card").toBe(true);
    messages = { "rosa@example.com": row("Rosa Diaz", "my new email is rosa.d@example.org") };
    expect(await asks({ ...rosa, email: "rosa.d@example.org" }), "a new email from her saved email").toBe(false);
    messages = { "+1 917 555 0398": row("Rosa Diaz", "new number 917 555 0411") };
    // The person's own Ask: a card; their own Allow goes through, even with "ask before every change" on.
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "ask" });
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "set to Ask").toBe(true);
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "allow" });
    t.app.services.settings.file.update((x) => {
      x.apps = { askEveryChange: true };
    });
    await t.host.call("connections.setPermission", { id: "apple_contacts", permission: "change_contacts", value: "allow" });
    expect(await asks({ ...rosa, phone: "+1 917 555 0411" }), "chose Allow: goes through").toBe(false);
  } finally {
    await t.stop();
  }
}, 60000);
