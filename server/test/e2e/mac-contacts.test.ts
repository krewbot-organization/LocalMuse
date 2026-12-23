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
