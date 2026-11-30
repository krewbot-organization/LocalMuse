// A search sends its token to the address it was read with (#23 review): ModelAccess may change both
// between calls, so each request reads the endpoint once.
import { afterAll, expect, test } from "bun:test";
import { WebSearch } from "../../src/search/web-search.ts";

const seen: Array<{ host: string; key: string | null }> = [];
const server = Bun.serve({
  port: 0,
  fetch: (req) => {
    seen.push({ host: new URL(req.url).pathname, key: req.headers.get("x-api-key") });
    return Response.json({ content: [{ type: "text", text: "ok" }] });
  },
});
afterAll(() => server.stop(true));

test("the token goes with the endpoint it came with, even when the endpoint changes every read", async () => {
  let n = 0;
  const search = new WebSearch({
    provider: () => "anthropic",
    model: () => "claude-haiku",
    // Each read is a new endpoint: /a with token-1, /b with token-2, ...
    modelEndpoint: () => {
      n++;
      return { baseUrl: `http://127.0.0.1:${server.port}/e${n}`, token: `token-${n}` };
    },
    tavilyKey: async () => undefined,
    hasTavilyKey: () => false,
  });
  await search.search("robots");
  expect(seen).toHaveLength(1);
  const [{ host, key }] = seen as [{ host: string; key: string }];
  expect(host.split("/")[1]).toBe(`e${key.split("-")[1]}`);
});
