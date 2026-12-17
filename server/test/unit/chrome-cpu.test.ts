// The hosted browser's CPU (2026-12-05). On a Base machine (2 shared CPUs) the baseline is about 12.5% of each CPU; past it the
// burst balance runs out and the Machine is throttled. Measured on a performance-2x Machine, 60 s on pch.com idle:
// 30 CPU-seconds with the old flags (24 of them SwiftShader compositing in the GPU process), 8 with software
// compositing, under 4 with that and reduced motion. WebGL stays on SwiftShader (bot checks look for it).
import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { Cdp } from "../../src/browser/cdp.ts";
import { chromeArgs } from "../../src/browser/chrome.ts";
import { Tab } from "../../src/browser/tab.ts";

const o = { exe: "chrome", viewport: { width: 1280, height: 832 } };

test("on Linux Chrome composites in software and keeps WebGL on SwiftShader; a Mac keeps its GPU", () => {
  const linux = chromeArgs("/p", o, true, "linux");
  expect(linux).toContain("--disable-gpu-compositing");
  expect(linux).toContain("--use-angle=swiftshader");
  expect(linux).not.toContain("--disable-gpu");
  // The hidden-window flags stay on everywhere.
  expect(linux).toContain("--disable-renderer-backgrounding");
  const mac = chromeArgs("/p", o, false, "darwin");
  expect(mac).not.toContain("--disable-gpu-compositing");
  expect(mac).not.toContain("--use-angle=swiftshader");
  expect(linux.join(" ")).not.toContain("WebAuth");
  expect(mac.join(" ")).not.toContain("WebAuth");
});

/** A stand-in browser that answers every command and notes what it was sent. */
function fakeBrowser() {
  const toBrowser = new PassThrough();
  const fromBrowser = new PassThrough();
  const sent: { method: string; params: any; sessionId?: string }[] = [];
  let partial = "";
  toBrowser.setEncoding("utf8");
  toBrowser.on("data", (chunk: string) => {
    const parts = (partial + chunk).split("\0");
    partial = parts.pop()!;
    for (const text of parts) {
      const m = JSON.parse(text);
      sent.push(m);
      const result =
        m.method === "Target.attachToTarget"
          ? { sessionId: "S1" }
          : m.method === "Target.getTargetInfo"
            ? { targetInfo: { url: "about:blank" } }
            : {};
      fromBrowser.write(`${JSON.stringify({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) })}\0`);
    }
  });
  return { cdp: Cdp.overPipe(toBrowser, fromBrowser), sent, end: () => fromBrowser.end() };
}

const reduced = (sent: { method: string; params: any; sessionId?: string }[]) =>
  sent.filter(
    (m) =>
      m.method === "Emulation.setEmulatedMedia" &&
      m.sessionId === "S1" &&
      m.params.features?.some((f: { name: string; value: string }) => f.name === "prefers-reduced-motion" && f.value === "reduce"),
  );

test("KrewBot's Chrome on a server tells its pages the user prefers reduced motion", async () => {
  const b = fakeBrowser();
  await Tab.attach(b.cdp, "T1", () => [], { reduceMotion: true });
  expect(reduced(b.sent).length).toBe(1);
  expect(b.sent.some((m) => m.method === "Page.addScriptToEvaluateOnNewDocument")).toBe(false);
  b.end();
});

test("where it's off (a Mac, the user's own Chrome) pages keep their motion", async () => {
  const b = fakeBrowser();
  await Tab.attach(b.cdp, "T1", () => [], { reduceMotion: false });
  expect(b.sent.some((m) => m.method === "Emulation.setEmulatedMedia")).toBe(false);
  expect(b.sent.some((m) => m.method === "Page.addScriptToEvaluateOnNewDocument")).toBe(false);
  b.end();
});

test("only hosted browsers use a smaller HTTP cache budget", () => {
  expect(chromeArgs("/p", { ...o, hosted: true }, true, "linux")).toContain("--disk-cache-size=33554432");
  expect(chromeArgs("/p", o, true, "linux").join(" ")).not.toContain("--disk-cache-size");
});
