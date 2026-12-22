import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";

test("adding and editing a contact waits for approval of the exact details, then runs on the Mac", async () => {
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
    const update = { id: "C7", name: "Rosa Diaz", phone: "+1 917 555 0398", address: { street: "12 Elm St", city: "Queens" } };
    // A new number someone sent: added, the old one kept (and the card says so).
    const added = { id: "C7", name: "Rosa Diaz", phone: "+1 917 555 0411" };
    for (const [tool, input, shown] of [
      ["mac_contact_create", create, "Add contact “Westside Aquatic Center”"],
      ["mac_contact_update", update, "Edit contact “Rosa Diaz” (id C7)"],
      ["mac_contact_add", added, "Add to contact “Rosa Diaz” (id C7): phone → +1 917 555 0411 (the old one stays, marked old)"],
    ] as const) {
      const tools = [{ name: `mcp__krewbot__${tool}`, input }];
      const before = calls.filter((c) => c.tool === tool).length;
      t.fake.enqueue({ tools }, { text: "Waiting for your OK" });
      await t.ask(t.mainChatId, "Save it");
      const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
      expect(card!.action).toContain(shown);
      expect(card!.action).toContain(tool === "mac_contact_create" ? "200 W Lake St, Chicago" : input.phone);
      expect(calls.filter((c) => c.tool === tool)).toHaveLength(before);
      t.fake.enqueue({ tools }, (req) => ({ text: req.toolResults.at(-1)!.text }));
      await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
      await t.app.services.turns.idle(t.mainChatId);
      expect(
        calls
          .filter((c) => c.tool === tool)
          .map((c) => c.args)
          .slice(before),
      ).toEqual([input]);
    }
  } finally {
    await t.stop();
  }
}, 60000);
