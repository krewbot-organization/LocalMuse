// The update server's Worker (updates/worker.js), run here against an in-memory bucket: which keys it serves, and a
// malformed address answered as not found, not as a server error.
import { expect, test } from "bun:test";
import { join } from "node:path";

type Worker = { fetch(request: Request, env: unknown): Promise<Response> };
const worker = ((await import(join(import.meta.dir, "../../../updates/worker.js"))) as { default: Worker }).default;
const bucket = new Map<string, string>([["models/llm/dev/manifest.json", "{}"]]);
const object = (key: string) => {
  const body = bucket.get(key);
  if (body === undefined) return null;
  return {
    size: body.length,
    httpEtag: '"e"',
    body: new Response(body).body,
    writeHttpMetadata() {},
  };
};
const env = { UPDATES: { get: async (key: string) => object(key), head: async (key: string) => object(key) } };
const get = (path: string) => worker.fetch(new Request(`https://updates.example${path}`), env);

test("a malformed percent-encoding is not found, not a server error", async () => {
  expect((await get("/models/llm/%E0%A4%A")).status).toBe(404);
  expect((await get("/%")).status).toBe(404);
});

test("a channel's model manifest is served briefly cached; an unknown key isn't served", async () => {
  const res = await get("/models/llm/dev/manifest.json");
  expect([res.status, res.headers.get("cache-control"), await res.text()]).toEqual([200, "public, max-age=300", "{}"]);
  expect((await get("/models/llm/nightly/manifest.json")).status).toBe(404);
  expect((await get("/uploads/llm/1-1/a.gguf")).status).toBe(404);
});
