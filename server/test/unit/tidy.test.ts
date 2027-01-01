// Old To-do items are asked about in one go; nothing closes without an answer, and some are never in it.
import { beforeEach, expect, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { Tracking, type TrackInput } from "../../src/tracking/tracking.ts";

const at = (day: string) => Date.parse(`${day}T09:00:00Z`);
let now = 0;
let db: ReturnType<typeof openDatabase>;
let tracking: Tracking;
const own = { turnId: "check-in", auto: true };
const add = (title: string, more: Partial<TrackInput> = {}, from: object = own) =>
  tracking.track("main", { title, status: "Open", ...more }, from).item.id;

beforeEach(() => {
  now = at("2026-12-01");
  db = openDatabase(":memory:");
  tracking = new Tracking(
    db,
    { publish() {} } as never,
    {} as never,
    () => now,
    (ms) => new Date(ms).toISOString().slice(0, 10),
  );
});

test("only the assistant's own old ones: no bill, nothing ahead, put off or recent, no account notice, nothing the person added", () => {
  const old = [add("Reply to Sara"), add("Sign up for the training", { dueDate: "2026-12-02" }), add("Label the coats")];
  add("Pay the gas bill", { status: "$68.00, Example Gas" });
  add("Renew the passport", { dueDate: "2027-02-01" });
  add("Answer Ben", { dueDate: "2026-12-10" });
  add("Pay the water bill");
  add("Miete überweisen");
  add("Send the form", { urgent: true, dueDate: "2026-12-17" });
  add("Ask Mia", {}, { turnId: "guest's chat", owner: false });
  db.query("UPDATE tracking_items SET updated_at = ? WHERE id = ?").run(at("2026-12-10"), add("Changed a week ago"));
  tracking.snooze(add("Call the vet"), at("2026-12-20"));
  tracking.track("main", { title: "Buy a present", status: "Open" });
  add("Book the trip", {}, { turnId: "chat", owner: true });
  const both = add("Ask Lee", { sourceRef: "gmail:lee" });
  tracking.track("main", { title: "Ask Lee", status: "Open", sourceRef: "gmail:lee" }, { turnId: "chat", owner: true });
  tracking.addNotice("main", { source: "gmail:n", mailId: "n", what: "passkey", serious: true });
  now = at("2026-12-14");
  add("New one");
  expect(tracking.tidy()).toBeUndefined();
  now = at("2026-12-17");
  expect(tracking.tidy()).toEqual({ kind: "weekly", itemIds: old });
  expect(tracking.openItems().map((i) => i.id)).toContain(both);
  expect(tracking.openItems()).toHaveLength(17);
});

test("closed ones can be brought back, kept ones aren't asked about again, and the next question is a week away", () => {
  const ids = ["A", "B", "C"].map((x) => add(`Reply to ${x}`));
  now = at("2026-12-20");
  const stranger = add("Recent");
  expect(tracking.answerTidy("weekly", [ids[0]!, stranger], [ids[1]!, ids[2]!]).map((i) => [i.id, i.state])).toEqual([
    [ids[0]!, "dismissed"],
  ]);
  expect(tracking.openItems().map((i) => i.id)).toEqual([ids[1]!, ids[2]!, stranger]);
  expect(tracking.closed().map((i) => i.id)).toEqual([ids[0]!]);
  expect(tracking.setDone(ids[0]!, false).state).toBe("open");
  for (const x of ["D", "E", "F"]) {
    const id = add(`Reply to ${x}`);
    db.query("UPDATE tracking_items SET created_at = ?1, updated_at = ?1 WHERE id = ?2").run(at("2026-12-01"), id);
  }
  now = at("2026-12-26");
  expect(tracking.tidy()).toBeUndefined();
  now = at("2026-12-27");
  const again = tracking.tidy()!.itemIds;
  expect(again).not.toContain(ids[1]!);
  expect(again).not.toContain(ids[2]!);
  // Nor the one brought back a few days ago.
  expect(again).toHaveLength(3);
});

test("what joined the question after the person looked is neither closed nor kept", () => {
  const ids = ["A", "B", "C"].map((x) => add(`Reply to ${x}`));
  now = at("2026-12-20");
  const late = add("Reply to D");
  db.query("UPDATE tracking_items SET created_at = ?, updated_at = ? WHERE id = ?").run(at("2026-12-02"), at("2026-12-02"), late);
  // One of the three was ticked on another device meanwhile.
  tracking.setDone(ids[2]!, true);
  tracking.answerTidy("weekly", [ids[0]!], [ids[1]!, ids[2]!]);
  expect(tracking.openItems().map((i) => i.id)).toEqual([ids[1]!, late]);
  expect(db.query("SELECT kept FROM tracking_items WHERE id = ?").get(late)).toEqual({ kept: 0 });
});

test("items from before it was kept who added them: asked about once, never again", () => {
  for (const x of ["A", "B", "C", "D"]) add(`Reply to ${x}`);
  db.query("UPDATE tracking_items SET added_by = NULL").run();
  now = at("2026-12-20");
  expect(tracking.tidy()).toMatchObject({ kind: "first" });
  const shown = tracking.tidy()!.itemIds;
  tracking.answerTidy("first", [], shown);
  expect(tracking.openItems()).toHaveLength(4);
  for (const x of ["E", "F", "G"]) add(`Reply to ${x}`);
  db.query("UPDATE tracking_items SET added_by = NULL, kept = 0").run();
  now = at("2027-02-20");
  expect(tracking.tidy()).toBeUndefined();
});

test("money to pay and a deadline that's only in the words are never offered, in the main languages", () => {
  for (const title of [
    "Zahlung an den Vermieter",
    "Überweisung an die Schule",
    "Kaution überweisen",
    "Paiement du dentiste",
    "Pago del colegio",
    "Pagamento asilo",
    "Transfer the deposit to the landlord",
    "Mortgage installment",
    "Settle the hospital balance",
    "Overdue subscription",
    "Apply for the grant by March 15",
    "Submit the visa form (deadline 2027-03-15)",
    "Antrag bis 15. März abgeben",
    "Envoyer le dossier avant le 15 mars",
    "Entregar los papeles antes del 15 de marzo",
  ])
    add(title);
  const plain = ["Reply to Sara", "Anna wrote on December 1", "Bilder sortieren"].map((x) => add(x));
  now = at("2026-12-20");
  expect(tracking.tidy()).toEqual({ kind: "weekly", itemIds: plain });
});
