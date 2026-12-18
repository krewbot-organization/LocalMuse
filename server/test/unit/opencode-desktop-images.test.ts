import { expect, test } from "bun:test";
import { OpenCodeEngine, takeDesktopImages } from "../../src/runtime/opencode/opencode-engine.ts";

test("Cua image bytes leave the MCP result before OpenCode records the turn", () => {
  const response = {
    result: {
      content: [
        { type: "text", text: "Window title" },
        { type: "image", mimeType: "image/png", data: "YQ==" },
        { type: "image", mimeType: "image/jpeg", data: "Yg==" },
      ],
    },
  };
  const images = takeDesktopImages(response);
  expect(response.result.content).toEqual([{ type: "text", text: "Window title" }]);
  expect(images).toEqual(
    ["YQ==", "Yg=="].map((data, i) => ({
      type: "media",
      media: { source: { type: "base64", data, mediaType: i ? "image/jpeg" : "image/png" } },
    })),
  );
  expect(takeDesktopImages(response)).toEqual([]);
});

test("the model hook provides inline images only during the request, never during compaction", async () => {
  const { GUARD_PLUGIN_SOURCE } = await import("../../src/runtime/opencode/guard-plugin.ts");
  const original = globalThis.fetch;
  const hooks = new Map<string, (e: unknown) => Promise<void>>();
  const turn = { desktopImages: takeDesktopImages({ result: { content: [{ type: "image", mimeType: "image/png", data: "YQ==" }] } }) };
  globalThis.fetch = (async () => Response.json(turn)) as unknown as typeof fetch;
  try {
    const { default: plugin } = await import("data:text/javascript;base64," + Buffer.from(GUARD_PLUGIN_SOURCE).toString("base64"));
    const hook = (key: string, fn: (e: unknown) => Promise<void>) => hooks.set(key, fn);
    await plugin.setup({ tool: { hook }, shell: { hook }, session: { hook }, model: { transform: () => {} } });
    const messages: { content: { media: { mediaType: string } }[] }[] = [];
    await hooks.get("context")!({ messages, system: [] });
    const asset = messages[0]!.content[1]!.media;
    expect(asset.mediaType).toBe("image/png");
    expect(String(asset)).toBe("data:image/png;base64,YQ==");
    const compact = { messages: [], system: [] };
    await hooks.get("compaction")!(compact);
    expect(compact.messages).toEqual([]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the MCP bridge strips direct and discovered Cua images, preserving other tools and isolating turns", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const turn = { req: { signal: controller.signal, mcp: { token: "current" } }, desktopImages: undefined as unknown };
  const other = { ...turn };
  const engine = Object.assign(Object.create(OpenCodeEngine.prototype), {
    opts: { mcpCatalogToken: "catalog" },
    turns: new Map([
      ["current", turn],
      ["other", other],
    ]),
  });
  const call = async (name: string, args: object = {}) => {
    const response: Response = await engine.proxyMcp(
      new Request("http://bridge.invalid/mcp", {
        method: "POST",
        headers: { authorization: "Bearer catalog" },
        body: JSON.stringify({ method: "tools/call", params: { name, arguments: args, _meta: { "ai.opencode/sessionID": "current" } } }),
      }),
    );
    return response.text();
  };
  const image = { type: "image", mimeType: "image/png", data: "YQ==" };
  let content: unknown[] = [image];
  globalThis.fetch = (async () => Response.json({ result: { content } })) as unknown as typeof fetch;
  try {
    expect(await call("run_tool", { name: "browser_screenshot" })).toContain("YQ==");
    expect(turn.desktopImages).toBeUndefined();
    expect(await call("run_tool", { name: "cua_get_window_state" })).not.toContain("YQ==");
    expect(turn.desktopImages).toHaveLength(1);
    expect(other.desktopImages).toBeUndefined();
    content = [{ type: "text", text: "Clicked" }];
    expect(await call("cua_click")).toContain("Clicked");
    expect(turn.desktopImages).toEqual([]);
    controller.abort();
    content = [image];
    expect(await call("cua_get_desktop_state")).not.toContain("YQ==");
    expect(turn.desktopImages).toEqual([]);
  } finally {
    globalThis.fetch = original;
  }
});
