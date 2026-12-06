// The test site of the browser-machine end-to-end test (run.sh), served on 127.0.0.1:8765 of each machine, so the
// same origin, http://localhost:8765, is "the site" wherever the browser runs. No real account: it logs in three
// ways, a persistent cookie, a session cookie, and a token in localStorage + IndexedDB, and /status shows all three.
// /anim is a page that never stops changing (for the live view's frame rate). Stateless: what it knows comes from
// the browser.
Bun.serve({
  hostname: "127.0.0.1",
  port: 8765,
  fetch(req) {
    const url = new URL(req.url);
    const cookies = Object.fromEntries(
      (req.headers.get("cookie") ?? "")
        .split(/;\s*/)
        .filter(Boolean)
        .map((c) => c.split("=")),
    );
    const html = (body: string, headers: [string, string][] = []) =>
      new Response(`<!doctype html><title>…</title>${body}`, {
        headers: new Headers([["content-type", "text/html"], ...headers]),
      });
    if (url.pathname === "/login") {
      const v = (url.searchParams.get("v") ?? "1").replace(
        /[^A-Za-z0-9-]/g,
        "",
      );
      return html(
        `<script>localStorage.setItem("token","${v}");const o=indexedDB.open("auth",1);o.onupgradeneeded=()=>o.result.createObjectStore("kv");o.onsuccess=()=>{const tx=o.result.transaction("kv","readwrite");tx.objectStore("kv").put("${v}","token");tx.oncomplete=()=>{document.title="done"}}</script>`,
        [
          [
            "set-cookie",
            `persist=${v}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`,
          ],
          ["set-cookie", `sess=${v}; Path=/; HttpOnly; SameSite=Lax`],
        ],
      );
    }
    if (url.pathname === "/status")
      return html(
        `<script>const server=${JSON.stringify({ persist: cookies.persist ?? null, sess: cookies.sess ?? null })};const o=indexedDB.open("auth",1);o.onupgradeneeded=()=>o.result.createObjectStore("kv");o.onsuccess=()=>{const r=o.result.transaction("kv").objectStore("kv").get("token");r.onsuccess=()=>{document.title="status:"+JSON.stringify({...server,localStorage:localStorage.getItem("token"),indexedDB:r.result??null})}}</script>`,
      );
    if (url.pathname === "/anim")
      return html(
        `<style>body{margin:0}</style><canvas id=c width=1280 height=800></canvas><script>const x=c.getContext("2d");let n=0;(function f(){n++;x.fillStyle="hsl("+(n*7%360)+",80%,50%)";x.fillRect(0,0,1280,800);x.fillStyle="#000";x.font="80px sans-serif";x.fillText(String(n),100,200);requestAnimationFrame(f)})();document.title="anim"</script>`,
      );
    if (url.pathname === "/held")
      return html(
        `<input id=i value="typed before"><script>document.title="held"</script>`,
      );
    return new Response("not found", { status: 404 });
  },
});
console.log("site on 127.0.0.1:8765");
