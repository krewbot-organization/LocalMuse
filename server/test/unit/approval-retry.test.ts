// Try again on a card whose page closed: offered only for a day after it expired, and never on the cards from before
// this version (a restart expires every browser approval with that reason, so the history would fill with Try again).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals, GRANT_LAPSED, GRANT_TTL_MS, PAGE_CLOSED, RETRY_WINDOW_MS } from "../../src/approvals/approvals.ts";
import { EventHub } from "../../src/core/events.ts";
import { Database } from "bun:sqlite";
import { MIGRATIONS, openDatabase } from "../../src/db/database.ts";

const dir = mkdtempSync(join(tmpdir(), "approval-retry-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Build the actual historical schema. Appending a migration must not change this fixture.
function beforeColumn(path: string, column: string) {
  const version = MIGRATIONS.findIndex((sql) => sql.includes(`ALTER TABLE approvals ADD COLUMN ${column} `));
  if (version < 1) throw new Error(`Missing approvals migration for ${column}`);
  const db = new Database(path, { create: true, strict: true });
  for (const sql of MIGRATIONS.slice(0, version)) db.run(sql);
  db.run(`PRAGMA user_version = ${version}`);
  return db;
}

test("an upgrade doesn't offer Try again on the page-closed cards from before it", () => {
  const path = join(dir, "upgrade.db");
  let db = beforeColumn(path, "retried_at");
  const add = (reason: string | null, decidedAt: number | null) =>
    (
      db
        .query(
          "INSERT INTO approvals (chat_id, tool, input_key, action, status, created_at, expires_at, decided_at, expired_reason) VALUES ('c', 'browser_click', ?, 'Click', 'expired', 1, 2, ?, ?) RETURNING id",
        )
        .get(String(Math.random()), decidedAt, reason) as { id: number }
    ).id;
  const restarted = add(`${PAGE_CLOSED} (KrewBot restarted)`, Date.now());
  const closed = add(PAGE_CLOSED, Date.now());
  const noTime = add(PAGE_CLOSED, null);
  const timedOut = add(null, Date.now());
  db.close();

  db = openDatabase(path);
  const retried = (id: number) =>
    (db.query("SELECT retried_at FROM approvals WHERE id = ?").get(id) as { retried_at: number | null }).retried_at;
  expect(retried(restarted)).toBeGreaterThan(0);
  expect(retried(closed)).toBeGreaterThan(0);
  expect(retried(noTime)).toBe(1);
  expect(retried(timedOut)).toBeNull();
  const approvals = new Approvals(db, new EventHub(db));
  for (const id of [restarted, closed, noTime]) expect(approvals.get(id).offersRetry).toBeUndefined();
  db.close();
});

test("an upgrade doesn't tell the agent that approvals it had long left unused lapsed; a recent one still works", () => {
  const path = join(dir, "lapsed.db");
  let db = beforeColumn(path, "grant_from");
  db.run("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'side', 'x', 1, 1)");
  const add = (tool: string, decidedAt: number) =>
    (
      db
        .query(
          "INSERT INTO approvals (chat_id, tool, input_key, action, status, created_at, expires_at, decided_at) VALUES ('c', ?, ?, 'Do', 'approved', 1, ?, ?) RETURNING id",
        )
        .get(tool, String(Math.random()), Date.now() + 3_600_000, decidedAt) as { id: number }
    ).id;
  const old = add("Bash", Date.now() - 3_600_000);
  const recent = add("Bash", Date.now() - 1_000);
  const friend = add("friend_answer", Date.now() - 3_600_000);
  db.close();

  db = openDatabase(path);
  const approvals = new Approvals(db, new EventHub(db));
  approvals.tick();
  expect(approvals.get(old)).toMatchObject({ status: "expired" });
  expect(approvals.get(old).expiredReason).toBe(GRANT_LAPSED);
  expect(approvals.get(recent).status).toBe("approved");
  expect(approvals.get(friend).status).toBe("approved");
  expect(approvals.takeAgentNotes("c")).toEqual([]);
  expect(GRANT_TTL_MS).toBe(600_000); // the migration's cut
  db.close();
});

test("Try again is offered for a day after the page closed", () => {
  let now = 1_000_000_000;
  const db = openDatabase(join(dir, "window.db"));
  const approvals = new Approvals(db, new EventHub(db), () => now);
  const a = approvals.queue("c", "browser_click", JSON.stringify({ browser: "b1" }), "Click “Pay”");
  approvals.expire(PAGE_CLOSED, () => true, "c");
  now += RETRY_WINDOW_MS - 60_000;
  expect(approvals.get(a.id).offersRetry).toBe(true);
  now += 120_000;
  expect(approvals.get(a.id).offersRetry).toBeUndefined();
  expect(() => approvals.retry(a.id, () => {})).toThrow(/in the last day/);
  db.close();
});

test("a Try again that can't start leaves the card as it was", () => {
  const db = openDatabase(join(dir, "start.db"));
  const approvals = new Approvals(db, new EventHub(db));
  const a = approvals.queue("c", "browser_click", JSON.stringify({ browser: "b1" }), "Click “Pay”");
  approvals.expire(PAGE_CLOSED, () => true, "c");
  expect(() =>
    approvals.retry(a.id, () => {
      throw new Error("Its chat was deleted");
    }),
  ).toThrow(/chat was deleted/);
  expect(approvals.get(a.id).offersRetry).toBe(true);
  expect(approvals.retry(a.id, () => {}).offersRetry).toBeUndefined();
  db.close();
});

test("an approved card whose page closed before it was used says it was approved, and still offers Try again", () => {
  const db = openDatabase(join(dir, "approved.db"));
  const approvals = new Approvals(db, new EventHub(db));
  const a = approvals.queue("c", "browser_click", JSON.stringify({ browser: "b1" }), "Click “Delete”");
  approvals.decide(a.id, "approve");
  expect(approvals.expire(PAGE_CLOSED, () => true, "c")).toEqual([]); // pending only, by default
  approvals.expire(PAGE_CLOSED, () => true, "c", true);
  expect(approvals.get(a.id)).toMatchObject({ status: "expired", offersRetry: true });
  expect(approvals.takeAgentNotes("c")).toEqual([
    `#${a.id} (Click “Delete”) was approved, but the page was closed before it was done. It wasn't done. If the task still needs it, do it again (it needs a new approval).`,
  ]);
  db.close();
});
