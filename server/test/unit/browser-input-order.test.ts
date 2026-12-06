// The user's input lands in the order it was sent (design §14, 2026-12-04): the apps no longer wait for each reply
// before sending the next, so a tap and the key right after it can be on the server at once. A tap takes longer
// (it checks the clipboard, the selection and whether the page now takes typing): the key must still come after it.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-input-order-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("input sent without waiting lands in order", async () => {
  const landed: string[] = [];
  const cdp = { close() {} } as unknown as Engine["cdp"];
  const tab = {
    cdp,
    close: async () => {},
    on() {},
    goto: async () => {},
    title: async () => "",
    url: () => "about:blank",
    watchCopies: async () => {},
    copied: async () => undefined,
    selected: async () => false,
    typing: async () => true,
    mouse: async (kind: string) => {
      await Bun.sleep(150);
      landed.push(kind);
    },
    press: async (key: string) => void landed.push(key),
    type: async (text: string) => void landed.push(text),
  } as unknown as Tab;
  const engine: Engine = { cdp, newTab: async () => tab, setCookies: async () => {}, close: async () => {}, onClose() {} };
  const b = new Browsers({ profileDir: join(dir, "p"), events: { publish() {} } as unknown as EventHub, launch: async () => engine });
  const { id } = await b.openPage("chat", "about:blank");
  b.setTakenOver(id, true);
  const replies = await Promise.all([
    b.input(id, { kind: "click", x: 10, y: 10 }),
    b.input(id, { kind: "text", text: "hi" }),
    b.input(id, { kind: "key", key: "Enter" }),
  ]);
  expect(landed).toEqual(["click", "hi", "Enter"]);
  expect(replies[0]).toMatchObject({ typing: true });
  // A failed one doesn't hold up the ones after it, and still reports its error.
  const failing = b.input(id, { kind: "click" });
  const after = b.input(id, { kind: "key", key: "Tab" });
  await expect(failing).rejects.toThrow(/Missing input fields/);
  await after;
  expect(landed.at(-1)).toBe("Tab");
  await b.stop();
});
