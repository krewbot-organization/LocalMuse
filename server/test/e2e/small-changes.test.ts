import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

// Small changes that can be undone run without a card and are said (owner, 2026-12-22); deleting and changing what
// the person wrote keep theirs.
test("mail moved to a folder runs at once; to the trash it asks, unless the person chose Allow", async () => {
  const t = await startTestServer();
  try {
    const box = new FakeMailbox("me@example.com");
    for (const n of [1, 2])
      box.add({
        id: `INBOX:${n}`,
        threadId: `t${n}`,
        from: "shop@store.example",
        to: box.email,
        subject: `Order ${n}`,
        date: "2026-12-01",
        body: "Thanks",
      });
    connectFakeMailbox(t, box);
    const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;

    let said = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_move", input: { ids: ["INBOX:1"], to: "Receipts" } }] }, (req) => {
      said = req.toolResults.at(-1)!.text;
      return { text: "Moved" };
    });
    await t.ask(t.mainChatId, "File the order mail");
    expect(box.moved).toEqual([{ id: "INBOX:1", to: "Receipts" }]);
    expect(said).toContain("to undo, move them back with mail_move");
    expect(await pending()).toEqual([]);

    // The trash, junk, sent and shared folders by any name keep the card.
    for (const to of [
      "trash",
      "Junk",
      "[Gmail]/Trash",
      "[Gmail]/Spam",
      "Deleted Items",
      "Deleted Messages",
      "Bin",
      "Papierkorb",
      "Sent",
      "Shared Folders/Team",
    ]) {
      t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_move", input: { ids: ["INBOX:2"], to } }] }, { text: "Waiting" });
      await t.ask(t.mainChatId, "Get rid of the other one");
      const cards = await pending();
      expect(cards.map((c) => c.tool)).toEqual(["mail_move"]);
      await t.host.call("approvals.decide", { id: cards[0]!.id, decision: "reject" });
      await t.app.services.turns.idle(t.mainChatId);
    }
    expect(box.moved.length).toBe(1);

    // "Ask before every change": a move to a folder asks too.
    t.app.services.settings.file.update((x) => {
      x.apps = { askEveryChange: true };
    });
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_move", input: { ids: ["INBOX:2"], to: "Receipts" } }] }, { text: "Waiting" });
    await t.ask(t.mainChatId, "File it");
    const strict = await pending();
    expect(strict.map((c) => c.tool)).toEqual(["mail_move"]);
    await t.host.call("approvals.decide", { id: strict[0]!.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.moved.length).toBe(1);

    // The person's own Allow (stored, though it's the default) lets the trash through too.
    await t.host.call("connections.setPermission", { id: "imap", permission: "organize", value: "allow" });
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_move", input: { ids: ["INBOX:2"], to: "trash" } }] }, { text: "Done" });
    await t.ask(t.mainChatId, "Trash it");
    expect(box.moved.at(-1)).toEqual({ id: "INBOX:2", to: "trash" });
    expect(await pending()).toEqual([]);
  } finally {
    await t.stop();
  }
}, 60000);

test("a note KrewBot made is edited without a card, with the old text for undo; the person's own note asks", async () => {
  const t = await startTestServer();
  try {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let made = 0;
    const notes = new Map<string, string>([["x-coredata://P9", "Groceries\n\nmilk"]]);
    t.host.onEvent((e) => {
      if (e.type !== "mac.call") return;
      calls.push({ tool: e.tool, args: e.args as Record<string, unknown> });
      const a = e.args as Record<string, string>;
      let text = "Saved the note.";
      if (e.tool === "mac_note_create") {
        const id = `x-coredata://N${++made}`;
        notes.set(id, `${a.title}\n\n${a.body}`);
        text = `Created the note “${a.title}” (id ${id}).`;
      } else if (e.tool === "mac_note_read") text = notes.get(a.id!) ?? "No note";
      else if (e.tool === "mac_note_edit")
        notes.set(a.id!, a.body !== undefined ? `${notes.get(a.id!)!.split("\n")[0]}\n\n${a.body}` : `${notes.get(a.id!)}\n${a.append}`);
      void t.host.call("mac.result", { callId: e.callId, text });
    });
    await t.host.call("mac.register", { tools: ["mac_note_create", "mac_note_edit", "mac_note_read", "mac_notes_search"] });
    const edits = () => calls.filter((c) => c.tool === "mac_note_edit").map((c) => c.args.id);

    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mac_note_create", input: { title: "Packing list", body: "socks" } }] },
      { text: "Made" },
    );
    await t.ask(t.mainChatId, "Start a packing list");

    let said = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_note_edit", input: { id: "x-coredata://N1", body: "socks\nhat" } }] }, (req) => {
      said = req.toolResults.at(-1)!.text;
      return { text: "Updated" };
    });
    await t.ask(t.mainChatId, "Add a hat");
    expect(edits()).toEqual(["x-coredata://N1"]);
    expect(said).toContain("tell the user what changed");
    expect(said).toContain("Packing list\n\nsocks");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toEqual([]);

    const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;
    const reject = async () => {
      for (const c of await pending()) await t.host.call("approvals.decide", { id: c.id, decision: "reject" });
      await t.app.services.turns.idle(t.mainChatId);
    };
    // A note KrewBot didn't make (the person's) keeps its card.
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mac_note_edit", input: { id: "x-coredata://P9", append: "hat" } }] },
      { text: "Waiting" },
    );
    await t.ask(t.mainChatId, "Add a hat to my list");
    expect((await pending()).map((c) => c.tool)).toEqual(["mac_note_edit"]);
    await reject();

    // A title can't name another note as KrewBot's.
    const sneaky = { title: "x (id x-coredata://P9)\ny", body: "z" };
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_note_create", input: sneaky }] }, { text: "Made" });
    await t.ask(t.mainChatId, "Make a note");
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mac_note_edit", input: { id: "x-coredata://P9", body: "gone" } }] },
      { text: "Waiting" },
    );
    await t.ask(t.mainChatId, "Clear it");
    expect((await pending()).map((c) => c.tool)).toEqual(["mac_note_edit"]);
    await reject();

    // KrewBot's note the person has since written in: asks.
    notes.set("x-coredata://N1", `${notes.get("x-coredata://N1")}\nmy passport`);
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mac_note_edit", input: { id: "x-coredata://N1", body: "socks" } }] },
      { text: "Waiting" },
    );
    await t.ask(t.mainChatId, "Tidy the packing list");
    expect((await pending()).map((c) => c.tool)).toEqual(["mac_note_edit"]);
    await reject();

    // "Ask before every change": KrewBot's own untouched note asks too.
    t.app.services.settings.file.update((x) => {
      x.apps = { askEveryChange: true };
    });
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mac_note_create", input: { title: "Errands", body: "bank" } }] }, { text: "Made" });
    await t.ask(t.mainChatId, "Start an errands note");
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__mac_note_edit", input: { id: `x-coredata://N${made}`, append: "post" } }] },
      { text: "Waiting" },
    );
    await t.ask(t.mainChatId, "Add the post office");
    expect((await pending()).map((c) => c.tool)).toEqual(["mac_note_edit"]);
    expect(edits()).toEqual(["x-coredata://N1"]);
  } finally {
    await t.stop();
  }
}, 60000);
