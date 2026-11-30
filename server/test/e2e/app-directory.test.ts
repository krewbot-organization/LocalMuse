// "Add an app" (design §15, I3–I5, I7) end to end: the tested list, a search that also asks the MCP
// Registry (a fake), logos the server downloads and serves, and an untested server whose tools start at Ask.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MOST_POPULAR, POPULAR } from "../../src/apps/directory.ts";
import { pngSize } from "../../src/apps/logos.ts";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { fakeWeb } from "../support/fake-web.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#123456" d="M0 0h24v24H0z"/></svg>';
let t: TestServer;
let notes: FakeConnector;
let registry: ReturnType<typeof Bun.serve>;
let searches = 0;
let iconFetches = 0;

beforeAll(async () => {
  notes = startFakeConnector({ auth: false });
  registry = Bun.serve({
    port: 0,
    fetch() {
      searches++;
      // Logos live on the (fake) public web: https only.
      const base = "https://logos.example.com";
      const entry = (name: string, server: Record<string, unknown>, status = "active") => ({
        server: { name, ...server },
        _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest: true } },
      });
      return Response.json({
        servers: [
          entry("io.example/notes", {
            title: "Example Notes",
            description: "Your notes",
            icons: [{ src: `${base}/icon.svg`, mimeType: "image/svg+xml" }],
            remotes: [{ type: "streamable-http", url: notes.url }],
          }),
          entry("io.example/scripted", {
            description: "A logo with a script",
            icons: [{ src: `${base}/bad.svg`, mimeType: "image/svg+xml" }],
            remotes: [{ type: "streamable-http", url: "https://scripted.example.com/mcp" }],
          }),
          entry("io.example/needs-key", {
            remotes: [{ type: "streamable-http", url: "https://k.example.com/mcp", headers: [{ name: "X-Key", isRequired: true }] }],
          }),
          entry("io.example/old", { remotes: [{ type: "streamable-http", url: "https://old.example.com/mcp" }] }, "deprecated"),
          entry("io.example/sse-only", { remotes: [{ type: "sse", url: "https://sse.example.com/sse" }] }),
          entry("com.notion/mcp", { remotes: [{ type: "streamable-http", url: "https://mcp.notion.com/mcp" }] }),
        ],
        metadata: { count: 6 },
      });
    },
  });
  const web = fakeWeb((url) => {
    if (url.pathname === "/icon.svg") {
      iconFetches++;
      return new Response(SVG, { headers: { "content-type": "image/svg+xml" } });
    }
    if (url.pathname === "/bad.svg") return new Response('<svg onload="alert(1)"></svg>');
    return new Response("not found", { status: 404 });
  });
  t = await startTestServer({ mcpRegistryUrl: `http://127.0.0.1:${registry.port}`, logoFetch: web });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  notes?.stop();
  registry?.stop(true);
}, 30_000);

describe("Add an app", () => {
  test("without a search: one list, the most used first (direct or through Composio), then A to Z; the registry isn't asked", async () => {
    const { apps } = await t.host.call("apps.directory", {});
    // The tested servers with bundled logos, and Composio's popular apps, each needing the Composio sign-in (R2).
    expect(apps.filter((a) => a.kind === "mcp")).toHaveLength(15);
    const composio = apps.filter((a) => a.kind === "composio");
    expect(composio.map((a) => a.id).sort()).toEqual([...POPULAR].sort());
    expect(composio.every((a) => a.needsComposio)).toBe(true);
    expect(apps).toHaveLength(15 + POPULAR.length);
    // Most popular first, in that order, whichever way they connect; then the rest by name.
    expect(apps.slice(0, MOST_POPULAR.length).map((a) => a.id)).toEqual(MOST_POPULAR);
    expect(apps.filter((a) => a.popular)).toHaveLength(MOST_POPULAR.length);
    const rest = apps.slice(MOST_POPULAR.length).map((a) => a.name);
    expect(rest).toEqual([...rest].sort((x, y) => x.localeCompare(y)));
    expect(apps.find((a) => a.id === "notion")).toEqual({
      id: "notion",
      name: "Notion",
      description: "Pages, databases and comments",
      kind: "mcp",
      url: "https://mcp.notion.com/mcp",
      logo: "notion",
      tested: true,
      added: false,
      popular: true,
    });
    expect(apps.every((a) => a.tested)).toBe(true);
    expect(searches).toBe(0);
  });

  test("a search adds the registry's usable remote servers, untested, with logos the server keeps", async () => {
    const { apps } = await t.host.call("apps.directory", { query: "notes" });
    const untested = apps.filter((a) => !a.tested);
    // Required headers, deprecated, SSE-only and the tested Notion are left out.
    expect(untested.map((a) => a.id)).toEqual(["io.example/notes", "io.example/scripted"]);
    expect(untested[0]).toMatchObject({ name: "Example Notes", description: "Your notes", url: notes.url, added: false });
    const key = untested[0]!.logoKey!;
    expect(key).toMatch(/^[a-f0-9]{32}$/);
    // The script makes it unusable: it has a key at once, but nothing loads, and it isn't listed again.
    await expect(t.host.call("apps.logo", { key: untested[1]!.logoKey! })).rejects.toThrow();
    // The SVG reaches the apps as a PNG of at most 128 px (the iPhone shows PNGs).
    const logo = await t.host.call("apps.logo", { key });
    expect(logo.mime).toBe("image/png");
    expect(pngSize(Buffer.from(logo.data, "base64"))).toEqual({ width: 128, height: 128 });

    // Searched again: answered from the cache, the logo isn't fetched again.
    const again = (await t.host.call("apps.directory", { query: "notes" })).apps.filter((a) => !a.tested);
    expect(again[1]!.logoKey).toBeUndefined();
    expect(searches).toBe(1);
    expect(iconFetches).toBe(1);
    await expect(t.host.call("apps.logo", { key: "0".repeat(32) })).rejects.toThrow();
  });

  test("an untested server's tools all start at Ask", async () => {
    const { connector } = await t.host.call("connectors.add", { url: notes.url, name: "Example Notes", untested: true });
    expect(connector.choice).toBe("ask");
    expect(connector.tools.every((x) => x.permission === "ask")).toBe(true);
    const { apps } = await t.host.call("apps.directory", { query: "notes" });
    expect(apps.find((a) => a.id === "io.example/notes")!.added).toBe(true);
  });
});
