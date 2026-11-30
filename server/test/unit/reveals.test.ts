// Revealed tools in a chat (design §15, I10): unused for a week they're hidden again in every chat, swept at
// most once an hour; revealing counts as using.
import { expect, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { MAX_REVEALED, Reveals, UNUSED_MS } from "../../src/mcp/reveals.ts";

const HOUR = 60 * 60 * 1000;

/** A database with side chats a and b. */
function db() {
  const d = openDatabase(":memory:");
  for (const id of ["a", "b"])
    d.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'side', ?, 0, 0)").run(id, id);
  return d;
}

test("a tool nobody used for a week is hidden again in every chat; the sweep runs at most hourly", () => {
  let now = 1_000_000_000_000;
  const r = new Reveals(db(), () => now);
  const changed: string[] = [];
  r.onChange((c) => changed.push(c));
  r.reveal("a", ["big__send_invoice"]);
  r.reveal("b", ["big__send_invoice", "big__list_invoices"]);
  expect([...r.revealedAnywhere()].sort()).toEqual(["big__list_invoices", "big__send_invoice"]);

  // Chat b uses one again half way through the week.
  now += UNUSED_MS / 2;
  r.reveal("b", ["big__list_invoices"]);
  changed.length = 0;

  // Just past a week since the first reveal: those unused since then go, in both chats.
  now += UNUSED_MS / 2 + HOUR;
  expect([...r.revealedAnywhere()]).toEqual(["big__list_invoices"]);
  expect(r.revealed("a").size).toBe(0);
  expect([...r.revealed("b")]).toEqual(["big__list_invoices"]);
  expect(changed.sort()).toEqual(["a", "b"]);
});

test("the sweep runs at most once an hour", () => {
  const t0 = 1_000_000_000_000;
  let now = t0 - UNUSED_MS + 60_000;
  const r = new Reveals(db(), () => now);
  r.reveal("a", ["big__x"]);
  now = t0;
  expect([...r.revealedAnywhere()]).toEqual(["big__x"]);
  // Half an hour on it's over a week old, but the last sweep was too recent.
  now = t0 + HOUR / 2;
  expect([...r.revealedAnywhere()]).toEqual(["big__x"]);
  now = t0 + HOUR;
  expect([...r.revealedAnywhere()]).toEqual([]);
});

test("at most MAX_REVEALED per chat: the least recently used go, never one revealed just now", () => {
  let now = 1_000_000_000_000;
  const r = new Reveals(db(), () => now);
  r.reveal(
    "a",
    Array.from({ length: MAX_REVEALED }, (_, i) => `big__t${i}`),
  );
  now += 1000;
  r.reveal("a", ["big__new"]);
  const left = r.revealed("a");
  expect(left.size).toBe(MAX_REVEALED);
  expect(left.has("big__new")).toBe(true);
});
