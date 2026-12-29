// Whether the browser counts as signed in to a site, and what a run nobody follows may do there (src/browser/reads-only.ts).
import { expect, test } from "bun:test";
import type { ElementInfo } from "../../src/browser/actions.ts";
import { type Act, type Control, onlyReads, signedInAt, type SiteCookie } from "../../src/browser/reads-only.ts";

const chrome = (ms: number) => (ms + 11_644_473_600_000) * 1000;
const cookie = (name: string, domain: string, more: Partial<SiteCookie> = {}): SiteCookie => ({
  name,
  domain,
  expires: 0,
  persistent: false,
  httpOnly: true,
  ...more,
});
const long = { persistent: true, expires: chrome(Date.now() + 90 * 86_400_000) };

test("signed in: a session cookie from before the run, also one for the whole domain; not one the visit itself set", () => {
  const bank = [cookie("SESSIONID", ".bank.example")];
  expect(signedInAt("my.bank.example", bank, bank)).toBe(true);
  expect(signedInAt("www.bank.example", bank, bank)).toBe(true);
  expect(signedInAt("my.bank.example", bank, [])).toBe(false);
  expect(signedInAt("otherbank.example", bank, bank)).toBe(false);
  expect(signedInAt("shop.example", [cookie("theme", "shop.example")], [cookie("theme", "shop.example")])).toBe(false);
  expect(signedInAt("app.shop.example", [cookie("auth", ".shop.example", long)], [])).toBe(true);
  for (const name of ["wordpress_logged_in_ab12", "_t", ".AspNetCore.Cookies", "remember_web_59ba", "connect.sid"])
    expect([name, signedInAt("x.example", [], [cookie(name, "x.example")])]).toEqual([name, true]);
});

const control = (c: Partial<Control>): Control => ({
  host: "x.example",
  stored: false,
  frame: false,
  paging: false,
  whole: true,
  opens: false,
  search: false,
  searches: false,
  submits: false,
  ...c,
});
const button = (name: string, more: Partial<ElementInfo> = {}) =>
  ({ name, tag: "button", button: true, submits: false, ...more }) as ElementInfo;
const may = (c: Partial<Control>, name = "", act: Act = "click", more: Partial<ElementInfo> = {}) =>
  onlyReads(control(c), button(name, more), act);

test("a button that isn't known to only show something is refused, in any language", () => {
  for (const name of [
    "Confirm",
    "Save",
    "Delete",
    "Remove",
    "Cancel",
    "OK",
    "Next",
    "Continue",
    "Accept",
    "Kündigen",
    "Elimina",
    "确认",
    "はい",
    "",
  ])
    expect([name, may({}, name)]).toEqual([name, false]);
  for (const name of ["Show more", "Page suivante", "Filter anwenden"]) expect([name, may({}, name)]).toEqual([name, true]);
  expect(may({ submits: true }, "Search")).toBe(false);
  // A number may count votes; in a list of pages it's a page.
  expect(may({}, "12")).toBe(false);
  expect(may({ paging: true }, "12")).toBe(true);
  // A trash icon inside a row that opens.
  expect(may({ opens: true, whole: false })).toBe(false);
  // A pinned bar's "Close" may close the ticket.
  expect(may({}, "Close", "click", { overlay: true })).toBe(false);
  expect(may({}, "No thanks", "click", { overlay: true })).toBe(true);
  // Rows and "Apply": a form that acts on them, not a filter.
  for (const act of ["click", "select"] as const) {
    expect(may({ filter: "Apply" }, "", act)).toBe(false);
    expect(may({ filter: "Apply filters" }, "", act)).toBe(true);
  }
  expect(may({ link: "https://x.example/a" }, "Delete")).toEqual({ open: "https://x.example/a" });
});

test("keys: moving around, yes; a site's shortcuts and what changes a list or presses a button, no", () => {
  for (const key of ["Escape", "Tab", "PageDown"]) expect(may({}, "Delete", { key })).toBe(true);
  for (const key of ["e", "#", "Delete", "Backspace", "Control+Enter", "Meta+Enter"])
    expect(may({ search: true }, "", { key })).toBe(false);
  expect(onlyReads(undefined, undefined, { key: "e" })).toBe(false);
  for (const key of ["Enter", "Space", "ArrowDown"]) expect(may({ frame: true }, "", { key })).toBe(false);
  expect(may({}, "Confirm", { key: "Enter" })).toBe(false);
  expect(may({}, "Confirm", { key: "Space" })).toBe(false);
  expect(may({ filter: "Filter" }, "", { key: "ArrowDown" }, { tag: "select" })).toBe(false);
  expect(may({ search: true }, "", { key: "Enter" }, { textInput: true })).toBe(true);
});

test("a search form is one by its button too, which Enter presses", () => {
  for (const sendsAs of ["", "Go", "Search", "Cerca"]) {
    expect(may({ searches: true, submits: true, sendsAs }, sendsAs)).toBe(true);
    expect(may({ search: true, sendsAs }, "", { key: "Enter" })).toBe(true);
  }
  for (const sendsAs of ["Löschen", "Delete rows"]) {
    expect(may({ searches: true, submits: true, sendsAs }, sendsAs)).toBe(false);
    expect(may({ search: true, sendsAs }, "", { key: "Enter" })).toBe(false);
  }
});
