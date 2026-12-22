// The updates worker (updates/worker.js) answers a range that starts at or past a file's end with 416 and the file's
// size, as HTTP says: R2 throws on one, and the worker answered 500, so a model download whose part was already whole
// failed every time.
import { expect, test } from "bun:test";
import { join } from "node:path";

const FILE = "models/llm/m.gguf";
const SIZE = 1000;
/** R2 as the worker uses it: get() throws on a range past the end, as R2 does. */
const env = {
  UPDATES: {
    async head(key: string) {
      return key === FILE ? { size: SIZE } : null;
    },
    async get(key: string, o: { range: Headers }) {
      if (key !== FILE) return null;
      const start = Number(/bytes=(\d+)-/.exec(o.range.get("range") ?? "")?.[1] ?? 0);
      if (start >= SIZE) throw new Error("get: The requested range is not satisfiable (10039)");
      return {
        size: SIZE,
        httpEtag: '"e"',
        range: o.range.has("range") ? { offset: start } : undefined,
        body: new Uint8Array(SIZE - start),
        writeHttpMetadata() {},
      };
    },
  },
};

test("a range past a file's end: 416 with its size; a range inside it: 206; another failure is still one", async () => {
  // A path that isn't a literal: the plain JS worker has no types for the typecheck to read.
  const path = join(import.meta.dir, "../../../updates/worker.js");
  const { default: worker } = (await import(path)) as { default: { fetch(r: Request, e: unknown): Promise<Response> } };
  const get = (range: string, key = FILE) => worker.fetch(new Request(`https://u.example/${key}`, { headers: { range } }), env);
  for (const range of [`bytes=${SIZE}-`, `bytes=${SIZE + 5}-`]) {
    const res = await get(range);
    expect([res.status, res.headers.get("content-range")]).toEqual([416, `bytes */${SIZE}`]);
  }
  const part = await get("bytes=400-");
  expect([part.status, part.headers.get("content-range"), (await part.arrayBuffer()).byteLength]).toEqual([
    206,
    `bytes 400-${SIZE - 1}/${SIZE}`,
    600,
  ]);
  // Not a range past the end (R2 failing for another reason): not hidden as a 416.
  const broken = { UPDATES: { ...env.UPDATES, get: async () => Promise.reject(new Error("R2 down")) } };
  await expect(worker.fetch(new Request(`https://u.example/${FILE}`, { headers: { range: "bytes=10-" } }), broken)).rejects.toThrow(
    "R2 down",
  );
});
