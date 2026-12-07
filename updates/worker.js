// Serves the Mac app's updates from the krewbot-updates R2 bucket (docs/releasing.md), one folder per channel:
//   /{dev,beta,prod}/appcast.xml   each channel's feed, read once a day by the Macs on it (apps/Mac/Sources/Updates.swift)
//   /{beta,prod}/KrewBot.dmg       the channel's download link: beta for testers, prod for krewbot.com
//   /dmg/KrewBot-<tag>.dmg         each released version, uploaded once and never changed
//   /models/<set>/...              voice calls' speech models (design §16), one folder per set, never changed:
//                                  manifest.json and the files it lists (apps/scripts/voice-models.sh uploads them)
//   /models/llm/<file>.gguf        "Run on this Mac"'s model weights, uploaded once and never changed
//                                  (the upload-local-models workflow)
// Read-only: only the workflow writes to the bucket, with its own R2 token.
// A model set's file: plain names in folders; "." and ".." segments are refused.
const MODEL = /^models\/fluidaudio-[0-9a-z.-]+\/(?!(.*\/)?\.\.?(\/|$))[A-Za-z0-9_.+\/-]+$/;
// A local model's weights: one plain file name.
const LLM = /^models\/llm\/[A-Za-z0-9][A-Za-z0-9_.+-]*\.gguf$/;

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (!/^((dev|beta|prod)\/appcast\.xml|(beta|prod)\/KrewBot\.dmg|dmg\/KrewBot-v[0-9]+\.[0-9]+\.[0-9]+\.dmg)$/.test(key) && !MODEL.test(key) && !LLM.test(key))
      return new Response("Not found", { status: 404 });
    const object = request.method === "HEAD" ? await env.UPDATES.head(key) : await env.UPDATES.get(key, { range: request.headers, onlyIf: request.headers });
    if (!object) return new Response("Not found", { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("accept-ranges", "bytes");
    // The feeds and the channels' links change with each promotion; a versioned DMG never does.
    headers.set("cache-control", key.startsWith("dmg/") || key.startsWith("models/") ? "public, max-age=31536000, immutable" : "public, max-age=300");
    if (key.endsWith(".xml")) headers.set("content-type", "application/xml; charset=utf-8");
    else if (key.endsWith(".json")) headers.set("content-type", "application/json");
    else if (key.startsWith("models/")) headers.set("content-type", "application/octet-stream");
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
