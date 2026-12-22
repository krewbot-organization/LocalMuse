// Serves the Mac app's updates from the krewbot-updates R2 bucket (docs/releasing.md), one folder per channel:
//   /{dev,beta,prod}/appcast.xml   each channel's feed, read once a day by the Macs on it (apps/Mac/Sources/Updates.swift)
//   /{beta,prod}/KrewBot.dmg       the channel's download link: beta for testers, prod for krewbot.com
//   /dmg/KrewBot-<tag>.dmg         each released version, uploaded once and never changed
//   /models/<set>/...              voice calls' speech models (design §16), one folder per set, never changed:
//                                  manifest.json and the files it lists (apps/scripts/voice-models.sh uploads them)
//   /models/llm/<file>.gguf|.tar   "Run on this Mac"'s model weights (a lamq model's are tars), uploaded once and never
//                                  changed (published separately with the list)
//   /models/llm/{dev,beta,prod}/manifest.json(.sig)  each channel's list of models to run on a Mac, and its signature
//                                  (published separately): changed by each publish, so cached briefly
//   /llama/<build>/llama-server-macos-arm64.tar.gz  the llama-server the Mac app bundles, built once by the llama-build
//                                  workflow and never changed (apps/scripts/bundle-server.sh pins its SHA-256)
//   /ds4/<build>/ds4-server-macos-arm64.tar.gz  DwarfStar's ds4-server, the same way (the ds4-build workflow)
//   /lamq/<build>/lamq-runtime-macos-arm64.tar.gz  lamq, the runtime the Mac app downloads with a lamq model, the same
//                                  way (the lamq-build workflow; server/src/runtime/local/lamq.ts pins its SHA-256)
//   /omlx/<build>/omlx-runtime-macos-arm64.tar.gz  qualified runtime by version, macOS target, commit, run and attempt
// Read-only: only the workflow writes to the bucket, with its own R2 token.
// A model set's file: plain names in folders; "." and ".." segments are refused.
const MODEL = /^models\/fluidaudio-[0-9a-z.-]+\/(?!(.*\/)?\.\.?(\/|$))[A-Za-z0-9_.+\/-]+$/;
// A local model's weights: one plain file name.
const LLM = /^models\/llm\/[A-Za-z0-9][A-Za-z0-9_.+-]*\.(gguf|tar)$/;
// A channel's local-model manifest or its signature.
const LLM_MANIFEST = /^models\/llm\/(dev|beta|prod)\/manifest\.json(\.sig)?$/;
// A model server build: llama.cpp's release, what was applied, and this repo's commit (b13132-inkling-0123abcde); or
// ds4's (or lamq's) commit and this repo's (68112aaa8-0123abcde).
const ENGINE =
  /^(llama\/b[0-9]+(-[a-z0-9]+)*-[0-9a-f]{9}\/llama-server|ds4\/[0-9a-f]{9}-[0-9a-f]{9}\/ds4-server|lamq\/[0-9a-f]{9}-[0-9a-f]{9}\/lamq-runtime|omlx\/[0-9]+\.[0-9]+\.[0-9]+-macos(15|26)-[0-9a-f]{9}-[0-9]+-[0-9]+\/omlx-runtime)-macos-arm64\.tar\.gz$/;

// A 416 for a range that starts at or past the end of `key`; undefined for any other request.
async function pastEnd(env, key, range) {
  const start = /^bytes=(\d+)-\d*$/.exec(range ?? "")?.[1];
  if (start === undefined) return undefined;
  const head = await env.UPDATES.head(key);
  if (!head || Number(start) < head.size) return undefined;
  return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}`, "accept-ranges": "bytes" } });
}

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    let key;
    try {
      key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    } catch {
      // A malformed percent-encoding (e.g. /%E0%A4%A): no such file, not a server error.
      return new Response("Not found", { status: 404 });
    }
    if (!/^((dev|beta|prod)\/appcast\.xml|(beta|prod)\/KrewBot\.dmg|dmg\/KrewBot-v[0-9]+\.[0-9]+\.[0-9]+\.dmg)$/.test(key) && !MODEL.test(key) && !LLM.test(key) && !LLM_MANIFEST.test(key) && !ENGINE.test(key))
      return new Response("Not found", { status: 404 });
    let object;
    try {
      object = request.method === "HEAD" ? await env.UPDATES.head(key) : await env.UPDATES.get(key, { range: request.headers, onlyIf: request.headers });
    } catch (err) {
      // R2 throws on a range that starts past the end (a download whose part is already whole asks for one): 416 with
      // the size, as HTTP says, not a server error.
      const unsatisfiable = await pastEnd(env, key, request.headers.get("range"));
      if (!unsatisfiable) throw err;
      return unsatisfiable;
    }
    if (!object) return new Response("Not found", { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("accept-ranges", "bytes");
    // The feeds, the channels' links and model manifests change with each promotion; a versioned DMG or a model never does.
    const fixed = (key.startsWith("dmg/") || key.startsWith("models/") || ENGINE.test(key)) && !LLM_MANIFEST.test(key);
    headers.set("cache-control", fixed ? "public, max-age=31536000, immutable" : "public, max-age=300");
    if (key.endsWith(".xml")) headers.set("content-type", "application/xml; charset=utf-8");
    else if (key.endsWith(".json")) headers.set("content-type", "application/json");
    else if (key.endsWith(".sig")) headers.set("content-type", "text/plain; charset=utf-8");
    else if (key.startsWith("models/")) headers.set("content-type", "application/octet-stream");
    else if (ENGINE.test(key)) headers.set("content-type", "application/gzip");
    else headers.set("content-type", "application/x-apple-diskimage");
    if (request.method === "HEAD") {
      headers.set("content-length", String(object.size));
      return new Response(null, { headers });
    }
    // A conditional request (If-None-Match, If-Modified-Since) whose copy is current: R2 returns no body.
    if (!("body" in object)) return new Response(null, { status: 304, headers });
    const range = object.range;
    if (range && request.headers.has("range")) {
      const start = range.offset ?? object.size - range.suffix;
      const length = range.length ?? object.size - start;
      headers.set("content-range", `bytes ${start}-${start + length - 1}/${object.size}`);
      headers.set("content-length", String(length));
      return new Response(object.body, { status: 206, headers });
    }
    headers.set("content-length", String(object.size));
    return new Response(object.body, { headers });
  },
};
