// A stand-in Chromium driven over --remote-debugging-pipe (the browser machine's agent starts it so): commands on fd 3,
// answers and events on fd 4, NUL-separated. Nothing draws. It keeps its cookies in memory, writes its "logins" into
// the profile as Chromium would (Default/Cookies, Default/LocalStorage), and leaves the files a pack must never carry
// (SingletonLock, a cache). Test.* methods drive it: login, read what it has, emit an event, answer late.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = `
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const profile = process.argv.find((a) => a.startsWith("--user-data-dir="))?.split("=")[1];
if (!process.argv.includes("--remote-debugging-pipe") || !profile) process.exit(2);
const out = createWriteStream("", { fd: 4 });
const input = createReadStream("", { fd: 3, encoding: "utf8" });
mkdirSync(profile + "/Default/Cache", { recursive: true });
writeFileSync(profile + "/SingletonLock", "fake-host-1");
writeFileSync(profile + "/Default/Cache/data_0", "cached page");
writeFileSync(profile + "/Default/History", "visited");
let cookies = [];
let targets = 0;
const send = (m) => out.write(JSON.stringify(m) + "\\0");
const save = () => writeFileSync(profile + "/Default/Cookies", JSON.stringify(cookies.filter((c) => !c.session)));
if (existsSync(profile + "/Default/Cookies")) cookies = JSON.parse(readFileSync(profile + "/Default/Cookies", "utf8"));
let buf = "";
input.on("data", (chunk) => {
  const parts = (buf + chunk).split("\\0");
  buf = parts.pop();
  for (const p of parts) handle(JSON.parse(p));
});
input.on("end", () => process.exit(0));
const urls = {};
function handle(m) {
  const r = (result) => send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
  const p = m.params ?? {};
  switch (m.method) {
    case "Browser.getVersion": return r({ product: "FakeChromium/1.0" });
    case "Storage.getCookies": return r({ cookies });
    case "Storage.setCookies":
      for (const c of p.cookies) {
        cookies = cookies.filter((x) => x.name !== c.name);
        cookies.push({ ...c, session: c.expires === undefined });
      }
      save();
      return r({});
    case "Target.createTarget": return r({ targetId: "T" + ++targets });
    // Enough of a page for a tab to open and go somewhere (a session moved here, 2026-12-21).
    case "Target.attachToTarget": return r({ sessionId: "S" + p.targetId });
    case "Target.getTargetInfo": return r({ targetInfo: { url: urls[p.targetId] ?? "about:blank" } });
    case "Page.navigate":
      urls[m.sessionId.slice(1)] = p.url;
      r({ frameId: m.sessionId.slice(1) });
      return send({ method: "Page.lifecycleEvent", sessionId: m.sessionId, params: { name: "DOMContentLoaded", frameId: m.sessionId.slice(1) } });
    case "Test.urls": return r({ urls });
    case "Test.login":
      cookies = cookies.filter((x) => x.name !== "persist" && x.name !== "sess");
      cookies.push({ name: "persist", value: p.value, domain: "localhost", path: "/", expires: 4102444800, session: false });
      cookies.push({ name: "sess", value: p.value, domain: "localhost", path: "/", session: true });
      save();
      mkdirSync(profile + "/Default", { recursive: true });
      writeFileSync(profile + "/Default/LocalStorage", p.value);
      return r({});
    case "Test.read": {
      const ls = existsSync(profile + "/Default/LocalStorage") ? readFileSync(profile + "/Default/LocalStorage", "utf8") : null;
      const get = (n) => cookies.find((c) => c.name === n)?.value ?? null;
      return r({ localStorage: ls, persist: get("persist"), sess: get("sess"), profile });
    }
    case "Test.emit": r({}); return send({ method: "Test.event", params: p });
    case "Test.late": return setTimeout(() => r({ late: true }), p.ms ?? 500);
    case "Browser.close": r({}); return setTimeout(() => process.exit(0), 20);
    default: return r({});
  }
}
`;

/** Writes the fake into `dir`; returns the executable to start as Chromium. */
export function fakePipeChrome(dir: string): string {
  writeFileSync(join(dir, "fake-pipe-chrome.mjs"), SCRIPT);
  const exe = join(dir, "chromium");
  writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-pipe-chrome.mjs")}" "$@"\n`);
  chmodSync(exe, 0o755);
  return exe;
}
