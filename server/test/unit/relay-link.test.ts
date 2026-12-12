// The assistant's relay link and who it lets in (the relay's protocol), against a stand-in relay that
// plays the relay's side: it challenges, checks the hello against the aid, forwards device connects and
// reports the assistant's answers.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { openDatabase } from "../../src/db/database.ts";
import { PASS_GRACE_SECONDS, RelayGate, TICKET_TRIES } from "../../src/relay/gate.ts";
import { jittered, RelayLink, type LinkState } from "../../src/relay/link.ts";
import { generateIdentity, sign, verify, type Identity } from "../../src/relay/signed.ts";

type Msg = Record<string, unknown>;
const TRUSTED = "T".repeat(43);

const relay = {
  link: undefined as ServerWebSocket<{ nonce: string; aid: string }> | undefined,
  hellos: 0,
  answers: [] as Msg[],
  /** Aids the relay doesn't know (not registered): refused at once with unknown_assistant. */
  unregistered: new Set<string>(),
  refusals: 0,
  pings: 0,
  /** How the relay answers a push ; undefined: it doesn't. */
  pushReply: undefined as ((m: Msg) => Msg | undefined) | undefined,
  server: Bun.serve<{ nonce: string; aid: string }>({
    port: 0,
    fetch(req, server) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/assistant") return new Response("no", { status: 404 });
      return server.upgrade(req, { data: { nonce: crypto.randomUUID(), aid: url.searchParams.get("aid") ?? "" } })
        ? undefined
        : new Response("upgrade", { status: 400 });
    },
    websocket: {
      open(ws) {
        if (relay.unregistered.has(ws.data.aid)) {
          relay.refusals++;
          ws.send(JSON.stringify({ t: "error", code: "unknown_assistant" }));
          return ws.close(1008, "unknown_assistant");
        }
        ws.send(JSON.stringify({ t: "challenge", nonce: ws.data.nonce }));
      },
      async message(ws, text) {
        if (String(text) === "ping") {
          relay.pings++;
          return void ws.send("pong");
        }
        const m = JSON.parse(String(text)) as Msg;
        if (m.t === "hello") {
          const v = await verify("lm-hello", String(m.jws), { now: Math.floor(Date.now() / 1000), id: ws.data.aid, maxAgeSeconds: 60 });
          if (v.claims.nonce !== ws.data.nonce) return ws.close(4400);
          relay.hellos++;
          relay.link?.close(4000); // a newer link replaces the older one
          relay.link = ws;
          ws.send(JSON.stringify({ t: "ready" }));
        } else if (m.t === "push") {
          relay.answers.push(m);
          const reply = relay.pushReply?.(m);
          if (reply) ws.send(JSON.stringify(reply));
        } else relay.answers.push(m);
      },
    },
  }),
};
afterAll(() => relay.server.stop(true));

async function until<T>(f: () => T | undefined, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) {
    const v = f();
    if (v !== undefined) return v;
  }
  throw new Error("timed out");
}

/** A device asks to connect: the relay forwards its proof and credential, and returns the assistant's answer. */
async function connect(assistant: Identity, device: Identity, credential: Msg, proofFor = assistant.id): Promise<Msg> {
  const session = crypto.randomUUID();
  const proof = await sign("lm-proof", { did: device.id, aid: proofFor, nonce: "n", iat: Math.floor(Date.now() / 1000) }, device);
  relay.link!.send(JSON.stringify({ t: "connect", session, did: device.id, proof, ...credential }));
  return until(() => relay.answers.find((a) => a.session === session));
}

describe("the relay link", () => {
  let assistant: Identity;
  let gate: RelayGate;
  let removed: Set<string>;
  let known: Set<string>;
  let friends: Set<string>;
  let gatewayKey: Identity;
  let link: RelayLink;
  let db: ReturnType<typeof openDatabase>;
  const states: LinkState[] = [];

  beforeEach(async () => {
    link?.stop();
    relay.link = undefined;
    assistant = await generateIdentity();
    removed = new Set();
    known = new Set();
    friends = new Set();
    gatewayKey = await generateIdentity();
    db = openDatabase(":memory:");
    gate = new RelayGate({
      identity: assistant,
      db,
      devices: { byDid: (did) => (known.has(did) ? { id: did, removed: removed.has(did) } : undefined) },
      isFriend: (did) => friends.has(did),
      onAccount: (oh) => oh === TRUSTED,
    });
    link = new RelayLink({ identity: assistant, url: () => `ws://127.0.0.1:${relay.server.port}`, gate, backoffMs: [50] });
    link.onChange((s) => states.push(s));
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
  });

  test("answers the challenge with its key and is ready", () => {
    expect(link.state()).toEqual({ state: "ready" });
  });

  test("a push is sent with an id and resolved with the relay's answer to that id", async () => {
    relay.pushReply = (m) => ({ t: "pushed", id: m.id, ...(m.sealed === "dead" ? { code: "gone" } : {}) });
    const [a, b] = await Promise.all([
      link.push({ grant: "g", pass: "p", sealed: "live" }),
      link.push({ grant: "g", pass: "p", sealed: "dead" }),
    ]);
    expect(a).toEqual({});
    expect(b).toEqual({ code: "gone" });
    const sent = relay.answers.filter((m) => m.t === "push");
    expect(sent.at(-2)).toMatchObject({ t: "push", grant: "g", pass: "p", sealed: "live" });
    expect(sent.at(-2)!.id).not.toBe(sent.at(-1)!.id);
    relay.pushReply = undefined;
  });

  test("a push nobody answers times out; one while not linked, or when the link drops, is not_linked", async () => {
    relay.pushReply = undefined;
    expect(await link.push({ grant: "g", pass: "p", sealed: "s" }, 50)).toEqual({ code: "timeout" });
    const waiting = link.push({ grant: "g", pass: "p", sealed: "s" });
    link.stop();
    expect(await waiting).toEqual({ code: "not_linked" });
    expect(await link.push({ grant: "g", pass: "p", sealed: "s" })).toEqual({ code: "not_linked" });
  });

  test("a push while the link is relinking waits for it (within its time) and goes out once it's ready", async () => {
    relay.pushReply = (m) => ({ t: "pushed", id: m.id });
    const seen = states.length;
    relay.link!.close(1012);
    // The relink can be quicker than a poll (full jitter): look for the drop in the state history.
    await until(() => (states.slice(seen).some((x) => x.state !== "ready") ? true : undefined));
    expect(await link.push({ grant: "g", pass: "p", sealed: "after-relink" }, 3000)).toEqual({});
    expect(relay.answers.filter((m) => m.t === "push").at(-1)).toMatchObject({ sealed: "after-relink" });
    relay.pushReply = undefined;
  });

  test("a QR ticket gets three tries; the first hello with its secret spends it", async () => {
    const { ticket, secret } = await gate.issueTicket();
    for (let i = 0; i < 3; i++) expect(await connect(assistant, await generateIdentity(), { ticket })).toMatchObject({ t: "accept" });
    expect(await connect(assistant, await generateIdentity(), { ticket })).toMatchObject({ t: "reject", code: "rejected" });

    const fresh = await gate.issueTicket();
    expect(await connect(assistant, await generateIdentity(), { ticket: fresh.ticket })).toMatchObject({ t: "accept" });
    const jti = JSON.parse(Buffer.from(fresh.ticket.split(".")[1]!, "base64url").toString()).jti as string;
    expect(await gate.redeemTicket(jti, secret)).toBe(false); // another QR's secret
    expect(await gate.redeemTicket(jti, undefined)).toBe(false);
    expect(await gate.redeemTicket(jti, fresh.secret)).toBe(true);
    expect(await gate.redeemTicket(jti, fresh.secret)).toBe(false); // spent
    expect(await connect(assistant, await generateIdentity(), { ticket: fresh.ticket })).toMatchObject({ t: "reject", code: "rejected" });
  });

  test("a join (lm-join) for an account this assistant is on is let in, once; another account's: account_off", async () => {
    const device = await generateIdentity();
    const iat = Math.floor(Date.now() / 1000);
    const lmJoin = (o: Record<string, unknown> = {}) =>
      sign("lm-join", { aid: assistant.id, did: device.id, oh: TRUSTED, iat, jti: "j1", ...o }, device);
    const same = await lmJoin();
    expect(await connect(assistant, device, { join: same })).toMatchObject({ t: "accept" });
    expect(await connect(assistant, device, { join: same })).toMatchObject({ t: "reject", code: "rejected" }); // its jti, again
    // Across a restart too: a new gate on the same database.
    const restarted = new RelayGate({ identity: assistant, db, devices: { byDid: () => undefined }, onAccount: () => true });
    expect(await restarted.admit(device.id, { join: same }, iat)).toEqual({ ok: false, code: "rejected" });
    expect(await connect(assistant, device, { join: await lmJoin({ jti: "j2", oh: "x".repeat(43) }) })).toMatchObject({
      code: "account_off",
    });
    expect(await connect(assistant, device, { join: await lmJoin({ jti: "j3", iat: iat - 121 }) })).toMatchObject({ code: "expired" });
    expect(await connect(assistant, device, { join: await lmJoin({ jti: "j4", did: assistant.id }) })).toMatchObject({ code: "bad_pass" });
    expect(
      await connect(assistant, device, {
        join: await sign("lm-join", { aid: assistant.id, did: device.id, oh: TRUSTED, iat, jti: "j5" }, assistant),
      }),
    ).toMatchObject({ code: "bad_pass" }); // not the device's key
    expect(await connect(assistant, device, { join: await lmJoin({ jti: "j6" }), pass: "p" })).toMatchObject({ code: "bad_pass" }); // two credentials
  });

  test("a friend's dial (peer) is let in only as a friend: never with a device's pass, QR ticket or join", async () => {
    const phone = await generateIdentity();
    known.add(phone.id);
    const pass = await gate.issuePass(phone.id);
    expect(await connect(assistant, phone, { pass, peer: "assistant" })).toMatchObject({ t: "reject", code: "unknown_device" });
    expect(await connect(assistant, phone, { pass: await gate.issuePass(phone.id) })).toMatchObject({ t: "accept" }); // as a device
    const device = await gateTicket();
    expect(await connect(assistant, await generateIdentity(), { ticket: device, peer: "assistant" })).toMatchObject({ code: "rejected" });
    const join = await sign(
      "lm-join",
      { aid: assistant.id, did: phone.id, oh: TRUSTED, iat: Math.floor(Date.now() / 1000), jti: "peer-j" },
      phone,
    );
    expect(await connect(assistant, phone, { join, peer: "assistant" })).toMatchObject({ code: "rejected" });
    // A friend: its pass and a friend invite's ticket, with or without peer (one-way: a relay may not say).
    const friend = await generateIdentity();
    friends.add(friend.id);
    expect(await connect(assistant, friend, { pass: await gate.issuePass(friend.id), peer: "assistant" })).toMatchObject({ t: "accept" });
    expect(await connect(assistant, friend, { pass: await gate.issuePass(friend.id) })).toMatchObject({ t: "accept" });
    const invite = (await gate.issueTicket(undefined, { friend: true })).ticket;
    expect(await connect(assistant, await generateIdentity(), { ticket: invite, peer: "assistant" })).toMatchObject({ t: "accept" });
  });

  const gateTicket = async () => (await gate.issueTicket()).ticket;

  test("an invite (lm-intro) admits no one any more: hosted devices sign in with Apple", async () => {
    const claims = {
      aid: assistant.id,
      owner: "cust",
      jti: "inv-1",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
      sh: "x",
    };
    const intro = await sign("lm-ticket", claims, gatewayKey);
    expect(await connect(assistant, await generateIdentity(), { intro })).toMatchObject({ t: "reject", code: "bad_pass" });
  });

  test("a pass lets its own device in until the device is removed; not another device", async () => {
    const phone = await generateIdentity();
    known.add(phone.id);
    const pass = await gate.issuePass(phone.id);
    expect(await connect(assistant, phone, { pass })).toMatchObject({ t: "accept" });
    const thief = await generateIdentity();
    expect(await connect(assistant, thief, { pass })).toMatchObject({ t: "reject", code: "bad_pass" });
    removed.add(phone.id);
    expect(await connect(assistant, phone, { pass })).toMatchObject({ t: "reject", code: "unknown_device" });
  });

  test("a pass or ticket from another assistant, or a proof for another assistant, is refused", async () => {
    const other = await generateIdentity();
    const phone = await generateIdentity();
    known.add(phone.id);
    const foreignPass = await sign("lm-pass", { aid: other.id, did: phone.id, iat: 0, exp: 9_999_999_999 }, other);
    expect(await connect(assistant, phone, { pass: foreignPass })).toMatchObject({ t: "reject", code: "bad_pass" });
    expect(await connect(assistant, phone, { pass: await gate.issuePass(phone.id) }, other.id)).toMatchObject({
      t: "reject",
      code: "bad_proof",
    });
  });

  test("a pass expired past its grace is a bad pass (it can't be renewed: the device pairs again)", async () => {
    const phone = await generateIdentity();
    known.add(phone.id);
    const old = await sign("lm-pass", { aid: assistant.id, did: phone.id, iat: 1, exp: 2 }, assistant);
    expect(await connect(assistant, phone, { pass: old })).toMatchObject({ t: "reject", code: "bad_pass" });
    const now = Math.floor(Date.now() / 1000);
    const justPast = await sign("lm-pass", { aid: assistant.id, did: phone.id, iat: 1, exp: now - PASS_GRACE_SECONDS - 1 }, assistant);
    expect(await connect(assistant, phone, { pass: justPast })).toMatchObject({ t: "reject", code: "bad_pass" });
  });

  test("a pass expired within its grace lets its device in to renew it (whatever the relay says); not once it's removed", async () => {
    const accepted: unknown[] = [];
    link.stop();
    link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      backoffMs: [50],
      onAccepted: (_session, did, via) => accepted.push({ did, via }),
    });
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
    const phone = await generateIdentity();
    known.add(phone.id);
    const now = Math.floor(Date.now() / 1000);
    const expired = await sign("lm-pass", { aid: assistant.id, did: phone.id, iat: now - 60 * 86_400, exp: now - 30 * 86_400 }, assistant);
    // The relay's flag is only a hint: the assistant checks the pass itself, flag or not.
    for (const flag of [{ passExpired: true }, {}])
      expect(await connect(assistant, phone, { pass: expired, ...flag })).toMatchObject({ t: "accept" });
    expect(accepted).toEqual([
      { did: phone.id, via: { renew: expired } },
      { did: phone.id, via: { renew: expired } },
    ]);
    // A current pass is no renewal.
    await connect(assistant, phone, { pass: await gate.issuePass(phone.id) });
    expect(accepted[2]).toEqual({ did: phone.id, via: "pass" });
    removed.add(phone.id);
    expect(await connect(assistant, phone, { pass: expired })).toMatchObject({ t: "reject", code: "unknown_device" });
    const stranger = await generateIdentity();
    expect(await connect(assistant, stranger, { pass: expired })).toMatchObject({ t: "reject", code: "bad_pass" });
  });

  test("when the relay drops the link, it comes back by itself", async () => {
    const before = relay.hellos;
    relay.link!.close(1011);
    await until(() => (relay.hellos > before && link.state().state === "ready" ? true : undefined));
  });

  test("a proof is good once: a relay replaying a device's connect is refused", async () => {
    const phone = await generateIdentity();
    known.add(phone.id);
    const pass = await gate.issuePass(phone.id);
    const proof = await sign("lm-proof", { did: phone.id, aid: assistant.id, nonce: "n", iat: Math.floor(Date.now() / 1000) }, phone);
    const send = (session: string) => {
      relay.link!.send(JSON.stringify({ t: "connect", session, did: phone.id, proof, pass }));
      return until(() => relay.answers.find((a) => a.session === session));
    };
    expect(await send("first")).toMatchObject({ t: "accept" });
    expect(await send("replayed")).toMatchObject({ t: "reject", code: "bad_proof" });
  });

  test("a session the sessions can't take (a reused id, over the caps) is refused with a code the device retries", async () => {
    link.stop();
    let room: "busy" | "too_many" = "busy";
    link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      backoffMs: [50],
      canAccept: () => room,
    });
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
    const phone = await generateIdentity();
    known.add(phone.id);
    expect(await connect(assistant, phone, { pass: await gate.issuePass(phone.id) })).toMatchObject({ t: "reject", code: "busy" });
    room = "too_many";
    expect(await connect(assistant, phone, { pass: await gate.issuePass(phone.id) })).toMatchObject({ t: "reject", code: "too_many" });
    // Refused for the caps, a ticket's tries aren't spent: it still admits as many times as before.
    const { ticket } = await gate.issueTicket();
    for (let i = 0; i < TICKET_TRIES + 1; i++)
      expect(await connect(assistant, await generateIdentity(), { ticket })).toMatchObject({ t: "reject" });
    link.stop();
    link = new RelayLink({ identity: assistant, url: () => `ws://127.0.0.1:${relay.server.port}`, gate, backoffMs: [50] });
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
    expect(await connect(assistant, await generateIdentity(), { ticket })).toMatchObject({ t: "accept" });
  });

  test("a device at its own cap: its pass takes its oldest session's place; a ticket or a bad pass doesn't", async () => {
    link.stop();
    const evicted: string[] = [];
    link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      backoffMs: [50],
      canAccept: () => "evict",
      evictOldest: (did) => void evicted.push(did),
    });
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
    const phone = await generateIdentity();
    known.add(phone.id);
    expect(await connect(assistant, phone, { pass: await gate.issuePass(phone.id) })).toMatchObject({ t: "accept" });
    expect(evicted).toEqual([phone.id]);
    expect(await connect(assistant, phone, { pass: "not-a-pass" })).toMatchObject({ t: "reject", code: "bad_pass" });
    expect(await connect(assistant, phone, { ticket: (await gate.issueTicket()).ticket })).toMatchObject({ t: "reject", code: "too_many" });
    expect(evicted).toEqual([phone.id]);
  });

  test("stopped, it closes and says off", async () => {
    link.stop();
    expect(link.state()).toEqual({ state: "off" });
  });
});

describe("linking again", () => {
  test("each retry waits a full-jitter delay: from nothing up to the step's", () => {
    expect(jittered(60_000, () => 0)).toBe(0);
    expect(jittered(60_000, () => 0.999999)).toBeLessThan(60_000);
    for (let i = 0; i < 1000; i++) {
      const d = jittered(15_000);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThan(15_000);
    }
  });

  test("while linked it sends the text keepalive, so the relay can tell a frozen link from a quiet one", async () => {
    const assistant = await generateIdentity();
    const gate = new RelayGate({
      identity: assistant,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
    });
    const link = new RelayLink({ identity: assistant, url: () => `ws://127.0.0.1:${relay.server.port}`, gate, keepaliveMs: 30 });
    const before = relay.pings;
    link.start();
    await until(() => (relay.pings >= before + 3 ? true : undefined));
    expect(link.state().state).toBe("ready");
    link.stop();
    const stopped = relay.pings;
    await Bun.sleep(100);
    expect(relay.pings).toBe(stopped);
  });

  test("an attempt that stalls (the socket opens, the relay says nothing) is given up and tried again", async () => {
    let opened = 0;
    const silent = Bun.serve({
      port: 0,
      fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: { open: () => void opened++, message: () => {} },
    });
    const assistant = await generateIdentity();
    const gate = new RelayGate({
      identity: assistant,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
    });
    const states: string[] = [];
    const link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${silent.port}`,
      gate,
      backoffMs: [10],
      handshakeMs: 100,
    });
    link.onChange((s) => states.push(s.state));
    link.start();
    await until(() => (opened >= 2 ? true : undefined));
    expect(states).toContain("error");
    link.stop();
    silent.stop(true);
  });

  test("the delays are spread: a relay deploy doesn't bring every assistant back in step", async () => {
    const assistant = await generateIdentity();
    const gate = new RelayGate({
      identity: assistant,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
    });
    const draws: number[] = [];
    const link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      backoffMs: [100],
      random: () => {
        const r = 0.5;
        draws.push(r);
        return r;
      },
    });
    link.start();
    await until(() => (link.state().state === "ready" ? true : undefined));
    console.log("dbg", JSON.stringify(link.state()), !!relay.link, relay.link?.readyState);
    relay.link!.close(1012);
    await until(() => (draws.length > 0 ? true : undefined));
    await until(() => (link.state().state === "ready" ? true : undefined));
    link.stop();
  });

  test("unknown_assistant: it says so, retries now and then, and links at once when registered", async () => {
    const assistant = await generateIdentity();
    const gate = new RelayGate({
      identity: assistant,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
    });
    relay.unregistered.add(assistant.id);
    const before = relay.refusals;
    const link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      backoffMs: [10],
      // Long enough that only relink() can bring it up within the test.
      unregisteredBackoffMs: [60_000],
      random: () => 1,
    });
    link.start();
    await until(() => (link.state().error === "unknown_assistant" ? true : undefined));
    await Bun.sleep(200);
    expect(relay.refusals - before).toBe(1); // the unregistered schedule, not the 10 ms one
    expect(link.state()).toEqual({ state: "error", error: "unknown_assistant" });
    relay.unregistered.delete(assistant.id); // registered
    link.relink();
    await until(() => (link.state().state === "ready" ? true : undefined));
    link.stop();
  });

  test("without relink, an unregistered assistant comes up on a later retry", async () => {
    const assistant = await generateIdentity();
    const gate = new RelayGate({
      identity: assistant,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
    });
    relay.unregistered.add(assistant.id);
    const link = new RelayLink({
      identity: assistant,
      url: () => `ws://127.0.0.1:${relay.server.port}`,
      gate,
      unregisteredBackoffMs: [50],
    });
    link.start();
    await until(() => (link.state().error === "unknown_assistant" ? true : undefined));
    relay.unregistered.delete(assistant.id); // a gateway's registration landed meanwhile
    await until(() => (link.state().state === "ready" ? true : undefined));
    link.stop();
  });
});
