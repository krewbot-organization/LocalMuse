// Withdrawn voice answers (approvals.withdraw) are kept by time, per device: another device withdrawing many answers
// (a guest flooding) never drops this one's, nor withdraws it; past 10 minutes (ample for a late frame) they go.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals } from "../../src/approvals/approvals.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";

const dir = mkdtempSync(join(tmpdir(), "approval-withdraw-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("a withdrawn answer is kept per device, against a flood from another, for 10 minutes", () => {
  const db = openDatabase(join(dir, "w.db"));
  let now = 1_000_000;
  const approvals = new Approvals(db, new EventHub(db), () => now);
  const { id } = db
    .query(
      "INSERT INTO approvals (chat_id, tool, input_key, action, status, created_at, expires_at) VALUES ('c', 'Bash', 'k', 'Run', 'pending', ?, ?) RETURNING id",
    )
    .get(now, now + 3_600_000) as { id: number };

  approvals.withdraw(id, "mine", "phone");
  for (let i = 0; i < 5000; i++) approvals.withdraw(id, `flood-${i}`, "guest");
  expect(() => approvals.refuseWithdrawn("mine", "phone")).toThrow(/withdrawn/);
  // Another device's withdrawal doesn't touch this device's answers.
  approvals.withdraw(id, "theirs", "guest");
  expect(() => approvals.refuseWithdrawn("theirs", "phone")).not.toThrow();
  expect(() => approvals.refuseWithdrawn("theirs", "guest")).toThrow(/withdrawn/);

  now += 9 * 60_000;
  expect(() => approvals.refuseWithdrawn("mine", "phone")).toThrow(/withdrawn/);
  now += 2 * 60_000;
  approvals.withdraw(id, "later", "phone"); // prunes what's older than 10 minutes
  expect(() => approvals.refuseWithdrawn("mine", "phone")).not.toThrow();
  expect(() => approvals.refuseWithdrawn("later", "phone")).toThrow(/withdrawn/);
  db.close();
});
