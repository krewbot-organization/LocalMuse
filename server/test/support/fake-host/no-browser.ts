// Preloaded into the fake host's "container" (fake-host/docker run): it never starts a browser on this machine
// (S7: no test opens a browser window on the Mac). launchChrome hands back a stand-in with blank tabs, so the
// migration check's Browser step still runs the server's own open and close, without a Chrome behind it.
import { readFileSync } from "node:fs";

const standIn = `
export async function launchChrome(_profileDir, _o) {
  const tab = () => {
    let closed = false;
    const on = { close: new Set() };
    return {
      closed,
      on(ev, fn) { if (ev === "close") on.close.add(fn); },
      async goto() {},
      async title() { return ""; },
      url() { return "about:blank"; },
      async close() { if (closed) return; closed = true; for (const fn of on.close) fn(); },
    };
  };
  return {
    cdp: undefined,
    async newTab() { return tab(); },
    async setCookies() {},
    async close() {},
    onClose() {},
  };
}
`;

Bun.plugin({
  name: "krewbot-no-browser",
  setup(build) {
    build.onLoad({ filter: /\/src\/browser\/chrome\.ts$/ }, ({ path }) => ({
      contents: readFileSync(path, "utf8").replace("export async function launchChrome(", "async function launchRealChrome(") + standIn,
      loader: "ts",
    }));
  },
});
