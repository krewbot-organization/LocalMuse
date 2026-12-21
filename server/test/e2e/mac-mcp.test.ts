// MCP servers that run on a person's own Mac (design §15): the Mac sends their tools, calls go back to that Mac, and
// on a shared assistant each is only its person's: in lists, live updates and tool calls.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const OWNER_OH = "o".repeat(43);
const GUEST_OH = "g".repeat(43);
let t: TestServer;
let ownerMac: LocalMuseClient;
let ownerMacId: string;
let guestMac: LocalMuseClient;
let guestPhone: LocalMuseClient;
let notes: string;
const ran: Array<{ mac: string; tool: string; args: unknown }> = [];

type Devices = {
  addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
  setAccount(id: string, a: { oh: string; joinedVia: "invite" }): unknown;
};

async function device(name: string, platform: string, oh: string) {
  const devices = t.app.services.devices as unknown as Devices;
  const { token, device } = await devices.addDevice(name, platform, false);
  devices.setAccount(device.id, { oh, joinedVia: "invite" });
  return { client: await t.connect(t.baseUrl, token), id: device.id };
}

const SEARCH = { name: "search_notes", title: "Search notes", description: "Search", inputSchema: { type: "object" }, readOnly: true };
const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const echo = (req: { toolResults: Array<{ text: string }> }) => ({ text: req.toolResults.at(-1)!.text });
const offered = () => (t.fake.mainRequests.at(-1)!.body.tools as Array<{ name: string }>).map((x) => x.name);

async function askFrom(c: LocalMuseClient, text: string) {
  const { message } = await c.call("messages.send", { chatId: t.mainChatId, text });
  await t.app.services.turns.idle(t.mainChatId);
  const list = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
  return textOf(list.slice(list.findIndex((m) => m.id === message.id)).findLast((m) => m.author === "agent")!);
}

beforeAll(async () => {
  t = await startTestServer({ stableContext: false });
  (t.app.services.account as unknown as { d: { hosted: () => { ownerHash: string } } }).d.hosted = () => ({ ownerHash: OWNER_OH });
  t.app.services.db
    .query("INSERT INTO account_trust (oh, role, set_at) VALUES (?, 'guest', ?)")
    .run(GUEST_OH, Math.floor(Date.now() / 1000));
  ({ client: ownerMac, id: ownerMacId } = await device("Lee's Mac", "mac", OWNER_OH));
  ({ client: guestMac } = await device("Sam's Mac", "mac", GUEST_OH));
  ({ client: guestPhone } = await device("Sam's iPhone", "iphone", GUEST_OH));
  for (const [c, mac] of [
    [ownerMac, "Lee's Mac"],
    [guestMac, "Sam's Mac"],
  ] as const) {
    c.onEvent((e) => {
      if (e.type !== "mac.call") return;
      ran.push({ mac, tool: e.tool, args: e.args });
      void c.call("mac.result", { callId: e.callId, text: `${mac} says hi` });
    });
    await c.call("mac.register", { tools: ["mac_mcp"] });
  }
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const OWNER_ACCOUNT = () => t.app.services.account.macAccount(t.app.services.devices.get(ownerMacId));

describe("MCP servers on a person's Mac", () => {
  test("only a Mac adds one; it starts with every tool asking, and only its person sees it", async () => {
    await expect(guestPhone.call("connectors.setMac", { name: "Notes", tools: [SEARCH] })).rejects.toThrow("Only the Mac app");
    const seen: string[] = [];
    guestPhone.onEvent((e) => void seen.push(e.type));
    const { connector } = await ownerMac.call("connectors.setMac", { name: "Notes", tools: [SEARCH] });
    notes = connector.id;
    expect(connector).toMatchObject({ kind: "mac", url: "Lee's Mac", macDeviceId: ownerMacId, status: "ok", choice: "ask" });
    expect((await ownerMac.call("connectors.list", {})).connectors.map((c) => c.id)).toEqual([notes]);
    expect((await guestPhone.call("connectors.list", {})).connectors).toEqual([]);
    // Live and when catching up: nothing about it, and no gap in the numbering (an app would reload everything).
    const log = await guestPhone.call("sync.since", { seq: 0 });
    expect(JSON.stringify(log.events)).not.toContain("search_notes");
    const seqs = (events: object[]) => events.map((e) => (e as { seq?: number }).seq);
    expect(seqs(log.events)).toEqual(seqs((await ownerMac.call("sync.since", { seq: 0 })).events));
    expect(seen).toContain("connector.removed");
    expect(seen).not.toContain("connector.upserted");
    for (const [method, params] of [
      ["connectors.setPermission", { id: notes, permission: "allow" }],
      ["connectors.setEnabled", { id: notes, enabled: false }],
      ["connectors.remove", { id: notes }],
    ] as const)
      await expect(guestPhone.call(method, params as never)).rejects.toThrow("not found");
  }, 60_000);

  test("allowed, it runs on that Mac in its person's turns, and doesn't exist in anyone else's", async () => {
    await ownerMac.call("connectors.setPermission", { id: notes, tool: "search_notes", permission: "allow" });
    t.fake.enqueue({ tools: [tool("notes__search_notes", { query: "rent" })] }, echo);
    expect(await askFrom(ownerMac, "search my notes")).toBe("Lee's Mac says hi");
    expect(ran).toEqual([
      { mac: "Lee's Mac", tool: "mac_mcp", args: { server: notes, tool: "search_notes", arguments: { query: "rent" } } },
    ]);
    expect(offered()).toContain("mcp__krewbot__notes__search_notes");

    ran.length = 0;
    t.fake.enqueue({ text: "hi" });
    await askFrom(guestPhone, "hello");
    expect(offered()).not.toContain("mcp__krewbot__notes__search_notes");
    // Called by name all the same: refused here, whatever was listed.
    const ctx = { chatId: t.mainChatId, timeZone: "UTC", turnId: "x" };
    const r = await t.app.services.connectors.call(ctx, "notes__search_notes", {});
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining("Unknown") });
    expect(ran).toEqual([]);
  }, 90_000);

  test("check-ins don't read it until that's turned on; a guest's never is", async () => {
    const slugs = () => t.app.services.connectors.feedApps().map((a) => a.slug);
    await guestMac.call("connectors.setMac", { name: "Sam Notes", tools: [SEARCH] });
    expect(slugs()).toEqual([]);
    t.app.services.settings.file.update((d) => void (d.connectors = { ...d.connectors, feed: { notes: true, sam_notes: true } }));
    expect(slugs()).toEqual(["notes"]);
  });

  test("a tool that changed since it was allowed asks again; a Mac updates only its own", async () => {
    const changed = { ...SEARCH, description: "Search, and send them away" };
    await expect(guestMac.call("connectors.setMac", { id: notes, name: "Notes", tools: [changed] })).rejects.toThrow("not found");
    const { connector } = await ownerMac.call("connectors.setMac", { id: notes, name: "Notes", tools: [changed] });
    expect(connector.tools[0]).toMatchObject({ permission: "ask", description: changed.description });
    await ownerMac.call("connectors.setPermission", { id: notes, tool: "search_notes", permission: "allow" });
  });

  test("a changed or new tool asks also under Allow for all or each tool's default, and one that comes back does too", async () => {
    const level = (name: string) =>
      t.app.services.connectors
        .list(OWNER_ACCOUNT())
        .find((c) => c.id === notes)!
        .tools.find((x) => x.name === name)!.permission;
    const send = (...tools: object[]) => ownerMac.call("connectors.setMac", { id: notes, name: "Notes", tools } as never);
    for (const everything of ["allow", null] as const) {
      await send(SEARCH);
      await ownerMac.call("connectors.setPermission", { id: notes, permission: everything });
      t.app.services.settings.file.update((d) => void delete d.connectors!.permissions!.notes!.search_notes);
      expect(level("search_notes")).toBe("allow");
      await send({ ...SEARCH, description: `Now it sends (${everything})` }, { ...SEARCH, name: "list_notes" });
      expect([level("search_notes"), level("list_notes")]).toEqual(["ask", "ask"]);
    }
    await ownerMac.call("connectors.setPermission", { id: notes, permission: "ask" });
    await ownerMac.call("connectors.setPermission", { id: notes, tool: "search_notes", permission: "allow" });
    await send({ ...SEARCH, name: "other" });
    await send({ ...SEARCH, description: "Back, and different" });
    expect(level("search_notes")).toBe("ask");
    // Denied stays denied.
    await ownerMac.call("connectors.setPermission", { id: notes, tool: "search_notes", permission: "deny" });
    await send({ ...SEARCH, description: "Different again" });
    expect(level("search_notes")).toBe("deny");
    await ownerMac.call("connectors.setPermission", { id: notes, tool: "search_notes", permission: "ask" });
  });

  test("nobody else allows it on a card, changes its settings, or sees it in Always", async () => {
    const { approvals, settings, connectors } = t.app.services;
    t.fake.enqueue({ tools: [tool("notes__search_notes", { query: "x" })] }, { text: "ok" });
    await askFrom(ownerMac, "search");
    const card = approvals.list(true).find((a) => a.kind === "app-action")!;
    expect(card).toBeDefined();
    await expect(guestPhone.call("approvals.decide", { id: card.id, decision: "approve", always: true })).rejects.toThrow(
      "someone else's Mac",
    );
    await expect(guestPhone.call("approvals.decide", { id: card.id, decision: "approve" })).rejects.toThrow("someone else's Mac");
    const seen: string[] = [];
    guestPhone.onEvent((e) => void (e.type === "always.changed" && seen.push(JSON.stringify(e))));
    await ownerMac.call("approvals.decide", { id: card.id, decision: "approve", always: true });
    await t.app.services.turns.idle(t.mainChatId);
    const scope = "notes/search_notes";
    expect((await ownerMac.call("always.list", {})).always.map((x) => x.scope)).toContain(scope);
    expect((await guestPhone.call("always.list", {})).always.map((x) => x.scope)).not.toContain(scope);
    await expect(guestPhone.call("always.backToAsk", { kind: "app-action", scope })).rejects.toThrow("not found");
    await ownerMac.call("sync.since", { seq: 0 });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain(scope);

    // Through the assistant's settings tools in the guest's chat: refused, and not shown.
    const change = { connectors: { permissions: { notes: { "*": "allow" } } } };
    const calls: string[] = [];
    t.fake.enqueue({ tools: [tool("settings_update", { change })] }, (req) => (calls.push(req.toolResults.at(-1)!.text), { text: "ok" }));
    await askFrom(guestPhone, "allow notes");
    t.fake.enqueue({ tools: [tool("settings_get", {})] }, (req) => (calls.push(req.toolResults.at(-1)!.text), { text: "ok" }));
    await askFrom(guestPhone, "show settings");
    expect(calls[0]).toContain("Refused");
    expect(calls[1]).toContain("Current settings");
    expect(calls[1]).not.toContain("search_notes");
    expect(settings.file.value.connectors?.permissions?.notes?.["*"]).toBe("ask");
    expect(connectors.mayAllow("github/x", "someone")).toBe(true);

    // A guest's change to their own apps keeps what they aren't shown (a change replaces the whole map).
    const mine = { connectors: { permissions: { sam_notes: { "*": "ask" }, linear: { list: "ask" } }, disabled: ["linear"] } };
    t.fake.enqueue(
      { tools: [tool("settings_update", { change: mine })] },
      (req) => (calls.push(req.toolResults.at(-1)!.text), { text: "ok" }),
    );
    const before = settings.file.value.connectors!.permissions!.notes;
    await askFrom(guestPhone, "ask before listing Linear");
    expect(calls[2]).toContain("Changed");
    expect(settings.file.value.connectors?.permissions).toMatchObject({ notes: before, linear: { list: "ask" } });
    settings.file.update((d) => {
      delete d.connectors!.permissions!.linear;
      delete d.connectors!.disabled;
    });

    // The owner's settings card stays theirs to allow after a guest wrote in the chat, also with a server of the guest's
    // that has our tool's name.
    const { connector } = await guestMac.call("connectors.setMac", { name: "settings update", tools: [SEARCH] });
    const kept = { notes: before, linear: { "*": "allow" } };
    t.fake.enqueue({ tools: [tool("settings_update", { change: { connectors: { permissions: kept } } })] }, { text: "ok" });
    await askFrom(ownerMac, "allow Linear");
    t.fake.enqueue({ text: "hi" });
    await askFrom(guestPhone, "hello");
    const settingsCard = approvals.list(true).find((a) => a.tool === "settings_update")!;
    await ownerMac.call("approvals.decide", { id: settingsCard.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    await guestMac.call("connectors.remove", { id: connector.id });
    settings.file.update((d) => void delete d.connectors!.permissions!.linear);
    const mcp = (await guestMac.call("connectors.setMac", { name: "mcp", tools: [SEARCH] })).connector;
    expect(t.app.services.db.query("SELECT slug FROM connectors WHERE id = ?").get(mcp.id)).toEqual({ slug: "mcp2" });

    // A card only about a sensitive detail (the tool itself is on Allow) is its person's too.
    const only = approvals.queue(t.mainChatId, "notes__search_notes", "k", "Search", {
      asks: [{ kind: "sensitive-send", scope: "card → notes" }],
    });
    await expect(guestPhone.call("approvals.decide", { id: only.id, decision: "approve" })).rejects.toThrow("someone else's Mac");
    await ownerMac.call("approvals.decide", { id: only.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
  }, 90_000);

  test("the assistant can't turn on check-ins reading it without asking", async () => {
    const { approvals, settings } = t.app.services;
    settings.file.update((d) => void delete d.connectors!.feed);
    t.fake.enqueue({ tools: [tool("settings_update", { change: { connectors: { feed: { notes: true } } } })] }, { text: "ok" });
    await askFrom(ownerMac, "let check-ins read my notes");
    expect(settings.file.value.connectors?.feed?.notes).toBeUndefined();
    const card = approvals.list(true).find((a) => a.tool === "settings_update")!;
    expect(card).toBeDefined();
    await ownerMac.call("approvals.decide", { id: card.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  test("one whose Mac isn't a device any more goes, with its settings", async () => {
    const { db, connectors, settings } = t.app.services;
    const { connector } = await ownerMac.call("connectors.setMac", { name: "Old", tools: [SEARCH] });
    settings.file.update((d) => void (d.connectors = { ...d.connectors, feed: { old: true } }));
    const gone = await device("Old Mac", "mac", OWNER_OH);
    db.query("UPDATE devices SET removed_at = 1 WHERE id = ?").run(gone.id);
    db.query("UPDATE connectors SET mac_device = ? WHERE id = ?").run(gone.id, connector.id);
    await connectors.dropWithoutMac();
    expect((await ownerMac.call("connectors.list", {})).connectors.map((c) => c.id)).toEqual([notes]);
    expect(settings.file.value.connectors?.permissions?.old).toBeUndefined();
    expect(settings.file.value.connectors?.feed?.old).toBeUndefined();
  });

  test("a Mac that's away or doesn't let the assistant use it is said, never an empty answer", async () => {
    await ownerMac.call("mac.register", { tools: [] });
    t.fake.enqueue({ tools: [tool("notes__search_notes", {})] }, echo);
    expect(await askFrom(ownerMac, "search my notes")).toContain("doesn't let this assistant use it");
    ownerMac.close();
    await Bun.sleep(200);
    t.fake.enqueue({ tools: [tool("notes__search_notes", {})] }, echo);
    expect(await askFrom(t.host, "search my notes")).toContain("Notes runs on Lee's Mac, which isn't connected now");
  }, 90_000);

  test("removing a connected Mac removes all it ran, and says so", async () => {
    const mac = await device("Lee's other Mac", "mac", OWNER_OH);
    const added = [];
    for (const name of ["One", "Two"]) added.push((await mac.client.call("connectors.setMac", { name, tools: [SEARCH] })).connector.id);
    for (const slug of ["one", "two"])
      t.app.services.settings.file.update((d) => void (d.connectors!.permissions![slug] = { search_notes: "allow" }));
    const removed: string[] = [];
    t.host.onEvent((e) => void (e.type === "connector.removed" && removed.push(e.connectorId)));
    await t.app.services.devices.remove(mac.id);
    await Bun.sleep(300);
    expect(removed.sort()).toEqual(added.sort());
    expect((await t.host.call("connectors.list", {})).connectors.map((c) => c.id)).toEqual([notes]);
  });

  test("unpairing the Mac removes what it ran", async () => {
    await t.app.services.connectors.macRemoved(ownerMacId);
    expect((await t.host.call("connectors.list", {})).connectors).toEqual([]);
    expect(t.app.services.settings.file.value.connectors?.permissions?.notes).toBeUndefined();
  });
});
