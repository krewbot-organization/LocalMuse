// The shared protocol fixtures (../../protocol/fixtures) must match the server's schemas, and cover every
// event and every method. The Swift client-core decodes the same files with its Codable types.
import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { Type, type TSchema } from "@sinclair/typebox";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Account,
  Approval,
  Chat,
  Device,
  FeedPost,
  Idea,
  LibraryItem,
  Message,
  Schedule,
  SearchHit,
  ServerInfo,
  TrackingItem,
} from "../../src/protocol/models.ts";
import { Methods, type MethodName } from "../../src/protocol/methods.ts";
import { DURABLE_TYPES, EVENT_TYPES, EventEnvelope } from "../../src/protocol/events.ts";
import {
  decodePairingLink,
  encodePairingLink,
  Health,
  HttpError,
  PairingPayload,
  PairRequest,
  PairResponse,
  UploadResponse,
} from "../../src/protocol/http.ts";

const dir = join(import.meta.dir, "../../../protocol/fixtures");
const load = (name: string) => Bun.file(join(dir, name)).json();

function expectValid(schema: TSchema, value: unknown, what = "") {
  const errors = [...Value.Errors(schema, value)].map((e) => `${what}${e.path} ${e.message}`);
  expect(errors).toEqual([]);
}

describe("protocol fixtures", () => {
  test.each([
    ["chat.json", Chat],
    ["message.json", Message],
    ["message-error.json", Message],
    ["approval.json", Approval],
    ["approval-expired.json", Approval],
    ["device.json", Device],
    ["server-info.json", ServerInfo],
    ["account.json", Account],
    ["tracking-item.json", TrackingItem],
    ["schedules.json", Type.Array(Schedule, { minItems: 2 })],
    ["library-items.json", Type.Array(LibraryItem, { minItems: 2 })],
    ["search-hits.json", Type.Array(SearchHit, { minItems: 4 })],
    ["feed-posts.json", Type.Array(FeedPost, { minItems: 2 })],
    ["ideas.json", Type.Array(Idea, { minItems: 4 })],
    // migration.connectCredentials after a move to the cloud: no link, the Mac joins through its account (results.json
    // has the link form).
    ["connect-credentials-join.json", Methods["migration.connectCredentials"].result],
  ] as const)("%s matches its schema", async (file, schema) => {
    expectValid(schema, await load(file));
  });

  test("search hits cover every kind", async () => {
    const hits = (await load("search-hits.json")) as Array<{ kind: string }>;
    expect(hits.map((h) => h.kind).sort()).toEqual(["chat", "feed", "library", "tracking"]);
  });

  test("every event type has a valid fixture; durable ones carry seq, ephemeral ones don't", async () => {
    const frames = (await load("events.json")) as Array<{ jsonrpc: string; method: string; params: { type: string; seq?: number } }>;
    for (const f of frames) {
      expect(f).toMatchObject({ jsonrpc: "2.0", method: "event" });
      expectValid(EventEnvelope, f.params, `${f.params.type} `);
      expect(typeof f.params.seq === "number").toBe(DURABLE_TYPES.has(f.params.type));
    }
    expect([...new Set(frames.map((f) => f.params.type))].sort()).toEqual([...EVENT_TYPES].sort());
  });

  test("every method has a result fixture that matches its schema", async () => {
    const results = (await load("results.json")) as Record<string, unknown>;
    expect(Object.keys(results).sort()).toEqual(Object.keys(Methods).sort());
    for (const [method, result] of Object.entries(results)) expectValid(Methods[method as MethodName].result, result, `${method} `);
  });

  test("every method has a params fixture that matches its schema (the Swift client encodes the same)", async () => {
    const params = (await load("params.json")) as Record<string, unknown>;
    expect(Object.keys(params).sort()).toEqual(Object.keys(Methods).sort());
    for (const [method, p] of Object.entries(params)) expectValid(Methods[method as MethodName].params, p, `${method} `);
  });

  test("the request/response frames match their method", async () => {
    const rpc = await load("rpc.json");
    expectValid(Methods["messages.send"].params, rpc.request.params);
    expectValid(Methods["messages.send"].result, rpc.result.result);
    expect(rpc.error.error.code).toBeNumber();
  });

  test("the pairing link decodes to its payload", async () => {
    const p = await load("pairing.json");
    expectValid(PairingPayload, p.payload);
    expect(decodePairingLink(p.link)).toEqual(p.payload);
  });

  test("a link with both routes is the direct one plus the relay's query (old apps read only d)", async () => {
    const p = await load("pairing.json");
    const b = p.bothRoutes;
    expect(decodePairingLink(b.link)).toEqual(p.payload);
    const key = JSON.parse(Buffer.from(new URL(b.link).searchParams.get("k")!, "base64url").toString());
    expect(encodePairingLink(p.payload, { aid: b.aid, key, ticket: b.ticket, secret: b.secret, relayUrl: b.relayUrl })).toBe(b.link);
  });

  test("the HTTP bodies match their schemas", async () => {
    const h = await load("http.json");
    expectValid(PairRequest, h.pairRequest);
    expectValid(PairResponse, h.pairResponse);
    expectValid(UploadResponse, h.uploadResponse);
    expectValid(Health, h.health);
    expectValid(HttpError, h.error);
  });
});

test("the apps know every method and event too: their own tests run only on a Mac, by hand", () => {
  const swift = (path: string) => readFileSync(join(import.meta.dir, "../../../apps/LocalMuseCore", path), "utf8");
  const results = swift("Tests/LocalMuseCoreTests/FixtureTests.swift");
  const events = swift("Sources/LocalMuseCore/Events.swift");
  expect(Object.keys(Methods).filter((m) => !results.includes(`"${m}": decode(`))).toEqual([]);
  expect(EVENT_TYPES.filter((e) => !events.includes(`case "${e}"`))).toEqual([]);
});
