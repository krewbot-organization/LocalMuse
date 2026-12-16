// The update server's Worker (updates/worker.js), run here against an in-memory bucket: which keys it serves, and a
// malformed address answered as not found, not as a server error.
import { expect, test } from "bun:test";
import { join } from "node:path";

type Worker = { fetch(request: Request, env: unknown): Promise<Response> };
const worker = ((await import(join(import.meta.dir, "../../../updates/worker.js"))) as { default: Worker }).default;
const DS4 = "ds4/68112aaa8-0123abcde/ds4-server-macos-arm64.tar.gz";
const LAMQ = "lamq/c7052976b-0123abcde/lamq-runtime-macos-arm64.tar.gz";
const omlx = (target: string) => `omlx/0.8.5-macos${target}-0123abcde-12345-1/omlx-runtime-macos-arm64.tar.gz`;
const bucket = new Map<string, string>([
  ["models/llm/dev/manifest.json", "{}"],
  ["models/llm/qwen4-lamq.tar", "tar"],
  ["models/llm/qwen4-lamq.tgz", "tar"],
  [omlx("15"), "tgz"],
  [omlx("26"), "tgz"],
  [omlx("14"), "tgz"],
  ["omlx/latest/omlx-runtime-macos-arm64.tar.gz", "tgz"],
  [LAMQ, "tgz"],
  ["lamq/latest/lamq-runtime-macos-arm64.tar.gz", "tgz"],
  [DS4, "tgz"],
  ["ds4/latest/ds4-server-macos-arm64.tar.gz", "tgz"],
]);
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

test("a ds4-server build is served as a fixed gzip; any other ds4 key isn't", async () => {
  const res = await get(`/${DS4}`);
  expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([
    200,
    "application/gzip",
    "public, max-age=31536000, immutable",
  ]);
  expect((await get("/ds4/latest/ds4-server-macos-arm64.tar.gz")).status).toBe(404);
});

test("a lamq runtime build is served as a fixed gzip, a lamq model's tar as weights; other keys aren't", async () => {
  const res = await get(`/${LAMQ}`);
  expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([
    200,
    "application/gzip",
    "public, max-age=31536000, immutable",
  ]);
  const tar = await get("/models/llm/qwen4-lamq.tar");
  expect([tar.status, tar.headers.get("content-type")]).toEqual([200, "application/octet-stream"]);
  expect((await get("/lamq/latest/lamq-runtime-macos-arm64.tar.gz")).status).toBe(404);
  expect((await get("/models/llm/qwen4-lamq.tgz")).status).toBe(404);
});

test("only versioned oMLX runtime builds for supported targets are served", async () => {
  for (const target of ["15", "26"]) {
    const res = await get(`/${omlx(target)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/gzip");
    expect(res.headers.get("cache-control")).toContain("immutable");
  }
  expect((await get(`/${omlx("14")}`)).status).toBe(404);
  expect((await get("/omlx/latest/omlx-runtime-macos-arm64.tar.gz")).status).toBe(404);
});
