// Serves the Mac app's updates from the krewbot-updates R2 bucket (docs/releasing.md):
//   /appcast.xml           the feed KrewBot reads once a day (SUFeedURL), rewritten by publish-update.yml
//   /appcast-test.xml      the test feed, for a Mac that asked for it (apps/Mac/Sources/Updates.swift)
//   /KrewBot-<tag>.dmg     each published version, never changed once uploaded
//   /KrewBot.dmg           the latest, for a download link on the website
// Read-only: only the workflow writes to the bucket, with its own R2 token.
export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    const key = decodeURIComponent(new URL(request.url).pathname.slice(1));
    if (!/^(appcast(-test)?\.xml|KrewBot(-[A-Za-z0-9.+-]+)?\.dmg)$/.test(key)) return new Response("Not found", { status: 404 });
    const object = request.method === "HEAD" ? await env.UPDATES.head(key) : await env.UPDATES.get(key, { range: request.headers, onlyIf: request.headers });
    if (!object) return new Response("Not found", { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("etag", object.httpEtag);
    headers.set("accept-ranges", "bytes");
    // The feed and the "latest" DMG change with each release; a versioned DMG never does.
    headers.set("cache-control", key.endsWith(".xml") || key === "KrewBot.dmg" ? "public, max-age=300" : "public, max-age=31536000, immutable");
    if (key.endsWith(".xml")) headers.set("content-type", "application/xml; charset=utf-8");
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
