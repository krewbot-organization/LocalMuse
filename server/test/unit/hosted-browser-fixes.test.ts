import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLoginForm } from "../../src/browser/actions.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { browserTools } from "../../src/mcp/tools/browser.ts";
import { queuedText } from "../../src/mcp/approval.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { buildSystemInstructions } from "../../src/memory/instructions.ts";
import { Wiki } from "../../src/memory/wiki.ts";
import type { Platform } from "../../src/protocol/models.ts";
import { hasMac } from "../../src/memory/instructions.ts";

// A hosted assistant with only an iPhone, ordering from Whole Foods on amazon.com (2026-11-23): it offered a
// cookie import "done on your Mac" (Remind me on my Mac / Not now), browser_login failed on Amazon's sign-in
// page ("There's no login form on this page"), and it told the user to ignore an approval already approved.

// ---- A page with a few inputs, enough for the selectors the page code runs -----------------------------

type Input = Record<string, string> & { visible?: string };

/** Matches one compound selector like `input[name*=email i]` or `input[autocomplete~=username]`. */
function matches(el: Input, selector: string): boolean {
  const m = /^input((?:\[[^\]]+\])*)$/.exec(selector.trim());
  if (!m) throw new Error(`the fake page doesn't know ${selector}`);
  for (const [, name, op, raw, flag] of m[1]!.matchAll(/\[([\w-]+)(?:([~*^$]?=)"?([^\]"\s]+)"?(\s+i)?)?\]/g)) {
    const have = el[name!];
    if (have === undefined) return false;
    if (!op) continue;
    const [a, b] = flag ? [have.toLowerCase(), raw!.toLowerCase()] : [have, raw!];
    const ok =
      op === "="
        ? a === b
        : op === "~="
          ? a.split(/\s+/).includes(b)
          : op === "*="
            ? a.includes(b)
            : op === "^="
              ? a.startsWith(b)
              : a.endsWith(b);
    if (!ok) return false;
  }
  return true;
}

function pageWith(inputs: Input[]): Tab {
  const document = {
    querySelectorAll: (sel: string) =>
      inputs
        .filter((el) => sel.split(",").some((s) => matches(el, s)))
        .map((el) => ({ getBoundingClientRect: () => (el.visible === "no" ? { width: 0, height: 0 } : { width: 294, height: 32 }) })),
  };
  return {
    evaluate: async (fn: unknown, arg?: unknown) =>
      new Function("document", `return (${String(fn)})(${arg === undefined ? "" : JSON.stringify(arg)})`)(document),
  } as unknown as Tab;
}

test("Amazon's sign-in (email first, autocomplete turned into webauthn by its script) is a login form", async () => {
  // As Chrome has the page once its script ran (the HTML says autocomplete="username").
  const amazon = pageWith([
    { type: "text", id: "ap_email_login", autocomplete: "webauthn", name: "email", inputmode: "email" },
    { type: "password", id: "auth-credential-autofill-hint", name: "password", visible: "no" },
  ]);
  expect(await hasLoginForm(amazon)).toBe(true);
});

test("a login form: a password field, or an email field; a page with only a search box isn't one", async () => {
  expect(
    await hasLoginForm(
      pageWith([
        { type: "text", name: "username" },
        { type: "password", name: "pw" },
      ]),
    ),
  ).toBe(true);
  expect(await hasLoginForm(pageWith([{ type: "email", name: "e" }]))).toBe(true);
  expect(await hasLoginForm(pageWith([{ type: "text", name: "field-keywords", id: "twotabsearchtextbox" }]))).toBe(false);
  expect(await hasLoginForm(pageWith([{ type: "email", name: "email", visible: "no" }]))).toBe(false);
});

// ---- No Mac, no Mac-only tools ----------------------------------------------------------------------

const stub = {} as never;

test("hasMac: on a Mac, or with one paired; a hosted assistant with only an iPhone has none", () => {
  expect(hasMac({ runsOn: "mac", paired: ["mac"] })).toBe(true);
  expect(hasMac({ runsOn: "hosted", paired: ["cli", "iphone", "mac"] })).toBe(true);
  expect(hasMac({ runsOn: "hosted", paired: ["cli", "iphone"] })).toBe(false);
  expect(hasMac({ runsOn: "server", paired: ["cli"] })).toBe(false);
});

test("without a Mac the cookie import isn't offered; with one it is", () => {
  let mac = false;
  const tools = browserTools(stub, stub, stub, stub, stub, undefined, undefined, undefined, undefined, undefined, undefined, () => mac);
  const cookies = tools.find((t) => t.name === "browser_import_cookies")!;
  expect(cookies.available?.()).toBe(false);
  // The ways to sign in on a hosted assistant stay.
  for (const name of ["browser_login", "browser_show_user"]) expect(tools.find((t) => t.name === name)!.available?.() ?? true).toBe(true);
  mac = true;
  expect(cookies.available?.()).toBe(true);
});

test("without a Mac no mac_* tool is offered", () => {
  let mac = false;
  const connections = { usable: () => true } as never;
  const tools = macTools(stub, stub, stub, connections, stub, () => mac);
  expect(tools.length).toBeGreaterThan(10);
  for (const t of tools) expect([t.name, t.available?.() ?? true]).toEqual([t.name, false]);
  mac = true;
  for (const t of tools) expect([t.name, t.available?.() ?? true]).toEqual([t.name, true]);
});

const dir = mkdtempSync(join(tmpdir(), "lm-hosted-browser-"));
const build = (runsOn: "mac" | "hosted" | "server", paired: Platform[]) =>
  buildSystemInstructions({
    assistantName: "Muse",
    wiki: new Wiki(dir, `${dir}.git`),
    memoryDir: dir,
    workspaceDir: dir,
    skillsDir: dir,
    sandboxed: true,
    runsOn,
    paired,
    writingFrom: "iphone",
  });

test("the prompt: hosted with only an iPhone signs in through the login card or the browser, never a cookie import or the Mac", () => {
  const p = build("hosted", ["cli", "iphone"]);
  expect(p).not.toContain("browser_import_cookies");
  expect(p).not.toContain("mac_* tools reach");
  expect(p).toContain("use browser_login, or browser_show_user so the user signs in themselves");
  expect(p).toContain("there are no mac_* tools");
  for (const [runsOn, paired] of [
    ["mac", ["mac"]],
    ["hosted", ["cli", "iphone", "mac"]],
  ] as const) {
    const q = build(runsOn, [...paired]);
    // The cookie import is said by its own tool's description, offered only with a Mac.
    expect(q).not.toContain("no cookie import");
    expect(q).toContain("mac_* tools reach the user's Mac");
  }
});

test("an approval no longer needed is never one the user is told to ignore or decline: said where approvals happen (2026-11-30)", async () => {
  // One text for our own tools and the engine's hook.
  expect(queuedText(7)).toContain("Never tell the user to ignore or decline it");
  const runner = await Bun.file(new URL("../../src/turns/turn-runner.ts", import.meta.url)).text();
  expect(runner).toContain("reason: queuedText(approval.id)");
  expect(runner).toContain("Do exactly that if the task still needs it");
});
