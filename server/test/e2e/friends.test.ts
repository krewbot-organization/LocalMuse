// Friends (docs/localmuse/friends.md), end to end: two real servers, each linked to the real relay (from the
// sibling checkout), become friends with a labelled invite (the invite is the consent), and one's assistant
// asks the other's through a side chat. The answering side sees only what it shares; a question beyond it
// becomes an editable card for its owner, drafted by a session that never talks to the friend; suggestions
// are only passed on; the answering queue says "busy" past its caps; Remove is silent and starts over fresh.
// Skipped when the relay checkout isn't there (CI without it).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import type { MainRequest, Reply } from "../../src/runtime/scripted-model.ts";
import { RelayDevice } from "../support/relay-device.ts";
import { spentFriendTicketsFrom } from "../../src/relay/gateway-mirror.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const haveRelay = existsSync(join(RELAY_DIR, "src/bun.ts"));
const T = (name: string) => `mcp__krewbot__${name}`;
/** The tools a request offered (Claude Code's own placeholder for deferred tools isn't one). */
const toolsOf = (req: MainRequest) =>
  (req.body.tools as Array<{ name: string }>).map((t) => t.name).filter((n) => n !== "DeferredToolPlaceholder");

let relay: { url: string; stop(): void };
let alice: TestServer;
let bob: TestServer;

async function until<T>(what: string, f: () => Promise<T | undefined | false> | T | undefined | false, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

function patchSettings(t: TestServer, patch: (s: any) => void) {
  const file = join(t.dirs.dataDir, "settings.json");
  const s = JSON.parse(readFileSync(file, "utf8"));
  patch(s);
  writeFileSync(file, JSON.stringify(s, null, 2));
}

async function linked(t: TestServer, assistantName: string, userName: string) {
  // Friends is alpha (docs/localmuse/alpha-features.md): on for these two.
  patchSettings(t, (s) => {
    s.relay = { url: relay.url };
    s.alpha = { friends: true };
  });
  await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
  await t.host.call("settings.setAssistantName", { name: assistantName });
  await t.host.call("settings.setUserName", { name: userName });
}

type Kind = "answer" | "side" | "draft";
type Step = Reply | ((req: MainRequest) => Reply);

/** The friend sessions' model replies, by kind (they run alongside the chat's own turns). */
function sessions(t: TestServer) {
  const queues: Record<Kind, Step[]> = { answer: [], side: [], draft: [] };
  const seen: Record<Kind, MainRequest[]> = { answer: [], side: [], draft: [] };
  t.fake.route = (req) => {
    const sys = JSON.stringify(req.body.system ?? "");
    const kind: Kind | undefined = sys.includes("you are in a side chat with")
      ? "side"
      : sys.includes("will see your draft on a card")
        ? "draft"
        : sys.includes("Right now you are talking with")
          ? "answer"
          : undefined;
    if (!kind) return undefined;
    seen[kind].push(req);
    const step = queues[kind].shift() ?? { text: "Done." };
    return typeof step === "function" ? step(req) : step;
  };
  return { queue: (kind: Kind, ...steps: Step[]) => queues[kind].push(...steps), seen };
}

/** The chat's notes from friends' side chats, as text. */
async function notes(t: TestServer, chatId: string): Promise<string[]> {
  const { messages } = await t.host.call("messages.list", { chatId });
  return messages.filter((m) => m.author === "system").map(textOf);
}

describe.skipIf(!haveRelay)("friends, through the relay", () => {
  let bobAtAlice: string;
  let aliceAtBob: string;
  let spareInvite: string;
  let A: ReturnType<typeof sessions>;
  let B: ReturnType<typeof sessions>;

  beforeAll(async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: 1000 });
    [alice, bob] = await Promise.all([startTestServer(), startTestServer()]);
    await Promise.all([linked(alice, "Ada", "Alice"), linked(bob, "Ben", "Bob")]);
    A = sessions(alice);
    B = sessions(bob);
  }, 60_000);
  afterAll(async () => {
    await Promise.all([alice?.stop(), bob?.stop()]);
    relay?.stop();
  });

  test("opening a labelled invite makes them friends at once, on both sides", async () => {
    spareInvite = (await alice.host.call("friends.createInvite", { label: "Spare" })).link;
    const { link } = await alice.host.call("friends.createInvite", { label: "Bobby" });
    // Alice's open invites are listed (2026-11-27), newest first.
    expect((await alice.host.call("friends.invites", {})).invites.map((i) => i.label)).toEqual(["Bobby", "Spare"]);
    const aliceAlerts: Array<{ title: string; body: string; friendId?: string }> = [];
    const unsubscribeAlice = alice.app.services.events.subscribe((e) => {
      if (e.type === "alert") aliceAlerts.push(e);
    });
    expect(link).toStartWith("krewbot://friend?");
    const { friend } = await bob.host.call("friends.useInvite", { link });
    // Bob's side lists Alice under the name her side gave; no accept step.
    expect(friend).toMatchObject({ name: "Alice", status: "friends" });
    aliceAtBob = friend.id;
    const atAlice = await until("Bob at Alice's", async () =>
      (await alice.host.call("friends.list", {})).friends.find((f) => f.status === "friends"),
    );
    // Alice's side lists him under her label, with his own name beneath.
    expect(atAlice).toMatchObject({ name: "Bobby", theirName: "Bob" });
    bobAtAlice = atAlice.id;
    // Alice is told by a notification (pushed when no app is open) that opens what to share with him (2026-11-27).
    unsubscribeAlice();
    expect(aliceAlerts).toEqual([
      expect.objectContaining({ title: "Bobby is now your friend", body: "Choose what to share with them.", friendId: bobAtAlice }),
    ]);
    // …and the opened invite isn't waiting any more.
    expect((await alice.host.call("friends.invites", {})).invites.map((i) => i.label)).toEqual(["Spare"]);
    // The label is written into settings.json, so the file reads by hand.
    const file = JSON.parse(readFileSync(join(alice.dirs.dataDir, "settings.json"), "utf8"));
    expect(file.friends.sharing[bobAtAlice].label).toBe("Bobby");

    // The same invite can't be used again by someone else.
    const other = await startTestServer();
    try {
      await linked(other, "Eve", "Eve");
      await expect(other.host.call("friends.useInvite", { link })).rejects.toThrow(/expired or was already used/);
    } finally {
      await other.stop();
    }
  }, 90_000);

  test("a friend's assistant can't use a device's QR, and a device can't use a friend invite", async () => {
    const { aid } = await alice.host.call("relay.status", {});
    const deviceTicket = await alice.app.services.relayGate.issueTicket();
    const stranger = await RelayDevice.create();
    await expect(
      import("../../src/relay/dialer.ts").then(({ dial }) =>
        dial({
          relayUrl: relay.url,
          aid,
          identity: stranger.identity,
          credential: { ticket: deviceTicket.ticket },
          hello: { role: "friend", secret: deviceTicket.secret },
        }),
      ),
    ).rejects.toThrow(/unknown_device/);
    const friendTicket = await alice.app.services.relayGate.issueTicket(undefined, { friend: true });
    await expect(stranger.connect(relay.url, aid, friendTicket)).rejects.toThrow(/unknown_device/);
    const { devices } = await alice.host.call("devices.list", {});
    expect(devices.some((d) => d.name === "Test iPhone")).toBe(false);
  }, 60_000);

  test("Bob asks; a side chat talks to Alice's assistant, which answers from only what she shares", async () => {
    await alice.app.services.wiki.write("food.md", "# Food\nAlice is vegetarian and loves Sichuan food.\n", "food");
    await alice.app.services.wiki.write("work.md", "# Work\nAlice works at Acme on the payments team.\n", "work");
    await bob.app.services.wiki.write("money.md", "# Money\nBob's salary is a secret.\n", "money");
    await alice.host.call("friends.setSharing", {
      friendId: bobAtAlice,
      sharing: { wikiPages: ["food.md"], note: "Dinner plans are fine" },
    });

    A.queue("answer", { tools: [{ name: T("friend_shared_read"), input: { kind: "wiki", id: "food.md" } }] }, (req) => {
      expect(req.toolResults[0]!.text).toContain("vegetarian");
      return { text: "Alice is vegetarian and loves Sichuan food." };
    });
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "What food does Alice like?" } }] },
      { text: "Sent." },
      (req) => ({
        tools: [
          { name: T("friend_done"), input: { result: req.lastUser.includes("vegetarian") ? "She's vegetarian; Sichuan." : "no idea" } },
        ],
      }),
      { text: "Done." },
    );
    bob.fake.enqueue(
      { tools: [{ name: T("friend_ask"), input: { friend: "Alice", request: "What food does Alice like?" } }] },
      { text: "Asked." },
    );
    const { chat } = await bob.host.call("chats.create", { title: "Dinner" });
    const alerts: Array<{ title: string; body: string; chatId: string }> = [];
    const unsubscribe = bob.app.services.events.subscribe((e) => {
      if (e.type === "alert") alerts.push(e);
    });
    await bob.host.call("messages.send", { chatId: chat.id, text: "Ask Alice what food she likes" });

    const said = await until("the result in Bob's chat", async () =>
      (await notes(bob, chat.id)).find((t) => t.includes("You asked Alice's assistant")),
    );
    // What was asked, then their answer quoted (2026-11-27: no "side chat" in what the owner reads).
    expect(said).toBe("You asked Alice's assistant: “What food does Alice like?”\n> She's vegetarian; Sichuan.");
    // …and in pieces, for the apps' message from Alice's assistant; still a friend's note underneath.
    const noteMsg = (await bob.host.call("messages.list", { chatId: chat.id })).messages.find((m) => m.author === "system")!;
    expect(noteMsg.parts[0]).toEqual({
      type: "text",
      text: said,
      from: "friend",
      friend: { label: "Alice", asked: "What food does Alice like?", answer: "She's vegetarian; Sichuan.", outcome: "answer" },
    });
    // The note starts no turn by itself: the last message stays the note.
    await Bun.sleep(1500);
    const { messages } = await bob.host.call("messages.list", { chatId: chat.id });
    expect(messages.at(-1)!.author).toBe("system");
    // …but Bob gets a notification, without Alice's words in it (decision of 2026-11-25).
    unsubscribe();
    expect(alerts).toEqual([
      expect.objectContaining({ chatId: chat.id, title: "Alice's assistant answered", body: "Open the chat to see the answer." }),
    ]);
    expect(JSON.stringify(alerts)).not.toContain("vegetarian");
    // Usage: the friend sessions are on their own line.
    expect((await alice.host.call("usage.get", {})).friends?.today.runs).toBeGreaterThan(0);
    // The activity line on the friend's row.
    expect((await bob.host.call("friends.list", {})).friends[0]!.activity).toMatchObject({ youAsked: 1 });

    // Alice's answering session saw neither her own instructions nor her other pages, and had only friend tools.
    const answering = A.seen.answer[0]!;
    const seen = JSON.stringify(answering.body);
    expect(seen).toContain("talking with Bobby's assistant");
    expect(seen).not.toContain("Acme");
    expect(seen).toContain("Dinner plans are fine");
    expect(toolsOf(answering).filter((n) => !n.startsWith(T("friend_")))).toEqual([]);
    // Bob's side chat neither: only his request, and friend tools.
    const side = B.seen.side[0]!;
    expect(JSON.stringify(side.body)).not.toContain("salary");
    expect(toolsOf(side).filter((n) => !n.startsWith(T("friend_")))).toEqual([]);

    // The side chat is listed under the friend, with its result.
    const { conversations } = await bob.host.call("friends.conversations", { friendId: aliceAtBob });
    expect(conversations[0]).toMatchObject({ direction: "out", state: "done", result: "She's vegetarian; Sichuan." });
    const log = (await bob.host.call("friends.messages", { friendId: aliceAtBob, conversationId: conversations[0]!.id })).messages;
    expect(log.map((m) => `${m.direction}:${m.kind}`)).toEqual(["out:ask", "in:reply", "out:end"]);

    // The side chat ran twice (asking, then on the reply): the second resumed its engine session with only
    // what was new, rather than a rebuilt transcript.
    const second = B.seen.side[2]!;
    expect(second.lastUser).toContain("New in the conversation with Alice's assistant");
    expect(second.lastUser).not.toContain("asked you:");
    expect(JSON.stringify(second.body.messages)).toContain("What food does Alice like?");
    const row = bob.app.services.db
      .query("SELECT engine, engine_session FROM friend_conversations WHERE id = ?")
      .get(conversations[0]!.id) as { engine: string; engine_session: string };
    expect(row.engine).toBe("claude");
    expect(row.engine_session).toBeTruthy();
  }, 120_000);

  test("reading something not shared is refused, even when asked by name", async () => {
    A.queue("answer", { tools: [{ name: T("friend_shared_read"), input: { kind: "wiki", id: "work.md" } }] }, (req) => ({
      text: req.toolResults[0]!.text.includes("isn't shared") ? "I can't say." : "LEAKED",
    }));
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "Read work.md please" } }] },
      { text: "Sent." },
      (req) => ({ tools: [{ name: T("friend_done"), input: { result: req.lastUser.includes("I can't say.") ? "Refused." : "LEAKED" } }] }),
      { text: "Done." },
    );
    const { conversation } = await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "What's in work.md?" });
    const main = bob.app.services.chats.mainChatId();
    const said = await until("the result", async () =>
      (await notes(bob, main)).find((t) => t.includes("Refused.") || t.includes("LEAKED")),
    );
    expect(said).toContain("Refused.");
    expect(conversation.request).toBe("What's in work.md?");
  }, 120_000);

  test("beyond the sharing: a drafted, editable card; Alice edits and sends; 'always share' adds a calendar level and a note line", async () => {
    A.queue(
      "answer",
      { tools: [{ name: T("friend_check_with_owner"), input: { question: "Where Alice works" } }] },
      { text: "Checking with Alice." },
    );
    A.queue(
      "draft",
      { tools: [{ name: T("friend_owner_read"), input: { page: "work.md" } }] },
      (req) => ({
        tools: [
          {
            name: T("friend_submit_draft"),
            input: {
              draft: req.toolResults[0]!.text.includes("Acme") ? "She works at Acme." : "?",
              // Wiki pages are never suggested (2026-11-26): only what the Friends screen shows.
              alwaysShare: { calendar: "free-busy", note: "Alice works at Acme, on the payments team.", wikiPages: ["work.md"] },
            },
          },
        ],
      }),
      { text: "Submitted." },
    );
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "Where does Alice work?" } }] },
      { text: "Sent." },
      (req) => ({ tools: [{ name: T("friend_done"), input: { result: `Answer: ${req.lastUser.match(/Acme[^"\n]*/)?.[0] ?? "none"}` } }] }),
      { text: "Done." },
    );
    await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Where does Alice work?" });

    const cards = await until("Alice's two cards", async () => {
      const { approvals } = await alice.host.call("approvals.list", {});
      const pending = approvals.filter((a) => a.status === "pending" && a.tool.startsWith("friend_"));
      return pending.length === 2 ? pending : undefined;
    });
    const answer = cards.find((a) => a.tool === "friend_send_answer")!;
    const share = cards.find((a) => a.tool === "friend_share_always")!;
    expect(answer.draft).toBe("She works at Acme.");
    expect(answer.action).toContain("Where does Alice work?");
    expect(share).toMatchObject({ critical: true });
    expect(share.action).toBe(
      'Always share with Bobby: calendar (free/busy); add to your note: "Alice works at Acme, on the payments team."',
    );
    expect(share.action).not.toContain("work.md");
    // The drafting session hears the note, never a list of pages to suggest.
    const sys = JSON.stringify(A.seen.draft[0]!.body.system ?? "");
    expect(sys).toContain("Dinner plans are fine");
    expect(sys).toContain("Never wiki pages");
    // The drafting session never had a way to talk to Bob's assistant.
    const drafting = A.seen.draft[0]!;
    expect(toolsOf(drafting).sort()).toEqual(
      ["friend_owner_calendar", "friend_owner_pages", "friend_owner_read", "friend_submit_draft"].map(T),
    );

    // Alice edits the draft: exactly her text is sent.
    await alice.host.call("approvals.decide", { id: answer.id, decision: "approve", text: "Acme, on payments." });
    const main = bob.app.services.chats.mainChatId();
    const said = await until("the edited answer at Bob's", async () => (await notes(bob, main)).find((t) => t.includes("Answer: Acme")));
    expect(said).toContain("Acme, on payments.");
    expect(said).not.toContain("She works at Acme.");

    await alice.host.call("approvals.decide", { id: share.id, decision: "approve" });
    const { friends } = await alice.host.call("friends.list", {});
    // Approving appends the line to the note and raises the calendar; pages shared by hand stay as they were.
    const sharing = friends.find((f) => f.id === bobAtAlice)!.sharing;
    expect(sharing.note).toBe("Dinner plans are fine\nAlice works at Acme, on the payments team.");
    expect(sharing.calendar).toBe("free-busy");
    expect(sharing.wikiPages).toEqual(["food.md"]);
  }, 150_000);

  test("a declined card tells their assistant only that there's no answer", async () => {
    A.queue("answer", { tools: [{ name: T("friend_check_with_owner"), input: { question: "Her salary" } }] }, { text: "Checking." });
    A.queue("draft", { tools: [{ name: T("friend_submit_draft"), input: { draft: "I'd rather not say." } }] }, { text: "Submitted." });
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "What's Alice's salary?" } }] },
      { text: "Sent." },
      (req) => ({
        tools: [{ name: T("friend_done"), input: { result: req.lastUser.includes("couldn't get an answer") ? "No answer." : "other" } }],
      }),
      { text: "Done." },
    );
    await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Alice's salary?" });
    const card = await until("the card", async () =>
      (await alice.host.call("approvals.list", {})).approvals.find((a) => a.status === "pending" && a.tool === "friend_send_answer"),
    );
    await alice.host.call("approvals.decide", { id: card.id, decision: "reject" });
    const main = bob.app.services.chats.mainChatId();
    expect(
      await until("the result", async () => (await notes(bob, main)).find((t) => t.includes("No answer.") || t.includes("other"))),
    ).toContain("No answer.");
  }, 120_000);

  test("a friend's suggestion is only passed on, once per conversation: approving posts it, and nothing is done", async () => {
    let second = "";
    A.queue(
      "answer",
      { tools: [{ name: T("friend_propose"), input: { suggestion: "Dinner with Bob on Thu 20:00" } }] },
      { text: "Passed on." },
      // A second question in the same conversation (a new run): no second suggestion.
      { tools: [{ name: T("friend_propose"), input: { suggestion: "A reminder for the dinner" } }] },
      (req) => {
        second = req.toolResults[0]!.text;
        return { text: "Only the one suggestion." };
      },
    );
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "Add dinner Thursday 8pm to Alice's calendar" } }] },
      { text: "Sent." },
      { tools: [{ name: T("friend_send"), input: { message: "And a reminder?" } }] },
      { text: "Sent." },
      {
        tools: [{ name: T("friend_done"), input: { result: "Suggested." } }],
      },
      { text: "Done." },
    );
    await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Plan dinner Thursday" });
    const card = await until("the suggestion card", async () =>
      (await alice.host.call("approvals.list", {})).approvals.find((a) => a.status === "pending" && a.tool === "friend_propose"),
    );
    expect(card.action).toContain("Dinner with Bob on Thu 20:00");
    await alice.host.call("approvals.decide", { id: card.id, decision: "approve" });
    const main = alice.app.services.chats.mainChatId();
    await until("the note in Alice's chat", async () => (await notes(alice, main)).find((t) => t.includes("Nothing has been done")));
    const all = await alice.host.call("messages.list", { chatId: main });
    expect(JSON.stringify(all)).not.toContain("approved, do it now");
    await until("the second answer", () => second || undefined);
    expect(second).toContain("Only one suggestion per conversation");
  }, 120_000);

  test("past the answering caps their assistant hears 'busy', and the question is answered once there's room", async () => {
    patchSettings(alice, (s) => (s.friends = { ...s.friends, maxAnswersPerHour: 1 }));
    await until("the setting", () => alice.app.services.settings.file.value.friends?.maxAnswersPerHour === 1);
    A.queue("answer", { text: "Sure, Thursday works." });
    B.queue(
      "side",
      { tools: [{ name: T("friend_send"), input: { message: "Is Thursday OK?" } }] },
      { text: "Sent." },
      (req) => ({
        tools: [{ name: T("friend_done"), input: { result: req.lastUser.includes("Thursday works") ? "Thursday's on." : "?" } }],
      }),
      { text: "Done." },
    );
    await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Thursday?" });
    await until("Bob hears busy", async () => {
      const m = (await bob.host.call("friends.messages", { friendId: aliceAtBob })).messages;
      return m.find((x) => x.kind === "waiting" && x.text.includes("busy"));
    });
    patchSettings(alice, (s) => (s.friends = { ...s.friends, maxAnswersPerHour: 60 }));
    const main = bob.app.services.chats.mainChatId();
    expect(await until("the answer", async () => (await notes(bob, main)).find((t) => t.includes("Thursday's on.")), 60_000)).toBeTruthy();
    // Bob's side: no more conversations than its own cap allows.
    patchSettings(bob, (s) => (s.friends = { ...s.friends, maxOutboundPerHour: 1 }));
    await until("Bob's setting", () => bob.app.services.settings.file.value.friends?.maxOutboundPerHour === 1);
    await expect(bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Again?" })).rejects.toThrow(
      /conversations with friends this hour/,
    );
    patchSettings(bob, (s) => (s.friends = { ...s.friends, maxOutboundPerHour: 20 }));
    await until("Bob's setting back", () => bob.app.services.settings.file.value.friends?.maxOutboundPerHour === 20);
  }, 120_000);

  test("Remove is silent and clean; an older invite can't bring them back, a new one starts fresh", async () => {
    await alice.host.call("friends.remove", { friendId: bobAtAlice });
    expect(alice.app.services.friends.get(bobAtAlice).status).toBe("removed");
    expect(alice.app.services.settings.file.value.friends?.sharing?.[bobAtAlice]).toBeUndefined();
    expect((await alice.host.call("friends.list", {})).friends.some((f) => f.id === bobAtAlice)).toBe(false);
    // Bob isn't told; his next message is refused, and his side chat says so.
    expect(bob.app.services.friends.get(aliceAtBob).status).toBe("friends");
    B.queue("side", { tools: [{ name: T("friend_send"), input: { message: "Still there?" } }] }, { text: "Sent." });
    await bob.host.call("friends.ask", { friendId: aliceAtBob, message: "Still friends?" });
    const main = bob.app.services.chats.mainChatId();
    await until("Bob hears", async () => (await notes(bob, main)).find((t) => t.includes("isn't taking messages")));
    expect(bob.app.services.friends.get(aliceAtBob).status).toBe("removed");

    // An invite Alice made before the Remove doesn't bring Bob back.
    await expect(bob.host.call("friends.useInvite", { link: spareInvite })).rejects.toThrow(/expired or was already used/);
    // A new one does, with nothing shared.
    const { link } = await alice.host.call("friends.createInvite", { label: "Bob again" });
    const { friend } = await bob.host.call("friends.useInvite", { link });
    expect(friend.status).toBe("friends");
    const back = await until("Bob back at Alice's", async () =>
      (await alice.host.call("friends.list", {})).friends.find((f) => f.name === "Bob again"),
    );
    expect(back.sharing).toEqual({});
  }, 120_000);

  test("an owner on an OpenCode model (API keys, ChatGPT, the free models) asks a friend too", async () => {
    // Found live: OpenCode's own server couldn't accept our connection inside the friend sandbox, so every
    // friend conversation of an OpenCode owner ended at once with "I couldn't get an answer".
    await bob.host.call("settings.setModel", { provider: "anthropic", token: "sk-ant-api03-test-token" });
    const alice2 = (await bob.host.call("friends.list", {})).friends.find((f) => f.status === "friends")!;
    const O = (name: string) => `krewbot_${name}`;
    A.queue("answer", { text: "Friday works too." });
    B.queue(
      "side",
      { tools: [{ name: O("friend_send"), input: { message: "Is Friday OK?" } }] },
      { text: "Sent." },
      (req) => ({ tools: [{ name: O("friend_done"), input: { result: req.lastUser.includes("Friday works") ? "Friday's on." : "?" } }] }),
      { text: "Done." },
    );
    await bob.host.call("friends.ask", { friendId: alice2.id, message: "Friday?" });
    const main = bob.app.services.chats.mainChatId();
    expect(
      await until(
        "the answer",
        async () => (await notes(bob, main)).find((t) => t.includes("Friday's on.") || t.includes("couldn't")),
        60_000,
      ),
    ).toContain("Friday's on.");
  }, 120_000);

  test("a cancelled invite stops working at once, here and in the gateway mirror's spent tickets", async () => {
    const { link } = await alice.host.call("friends.createInvite", { label: "Dana" });
    const open = (await alice.host.call("friends.invites", {})).invites.find((i) => i.label === "Dana")!;
    expect(open.id).toStartWith("friend:");
    await alice.host.call("friends.cancelInvite", { id: open.id });
    expect((await alice.host.call("friends.invites", {})).invites.some((i) => i.id === open.id)).toBe(false);
    expect(spentFriendTicketsFrom(alice.app.services.db)).toContain(open.id);
    // Cancelling twice, or something not an open invite: not found.
    await expect(alice.host.call("friends.cancelInvite", { id: open.id })).rejects.toThrow(/not found/i);
    const other = await startTestServer();
    try {
      await linked(other, "Eve", "Eve");
      await expect(other.host.call("friends.useInvite", { link })).rejects.toThrow(/expired or was already used/);
    } finally {
      await other.stop();
    }
  }, 90_000);

  test("an invite carries the owner's name, never 'the owner': without one it's refused until they say it", async () => {
    // Found live: a new assistant that didn't know its owner's name sent invites as "the owner", and its friend
    // saw "You and the owner are now friends" (decision of 2026-11-26: the invite sheet asks for the name).
    await alice.host.call("settings.setUserName", { name: "" });
    try {
      await expect(alice.host.call("friends.createInvite", { label: "Carol" })).rejects.toThrow(/Say your name first/);
      await alice.host.call("settings.setUserName", { name: "Alice" });
      const { link } = await alice.host.call("friends.createInvite", { label: "Carol" });
      expect(new URL(link.replace("krewbot://", "https://x/")).searchParams.get("n")).toBe("Alice");
      expect(link).not.toContain("the+owner");
    } finally {
      await alice.host.call("settings.setUserName", { name: "Alice" });
    }
  });
});
