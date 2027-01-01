// The To-do page's states for the apps' UI tests (serve-for-clients.ts --todo=<state>), made-up data only.
// full: the account question, more than five things for now, some later, and the weekly question about old ones.
// first: a single account notice and the one-time question about things from before it was kept who added what.
// empty: nothing open.
import type { TestServer } from "./harness.ts";

const DAY = 86_400_000;

export function seedTodo(t: TestServer, state: string): void {
  const { tracking, db } = t.app.services;
  db.run("DELETE FROM tracking_items");
  db.run("DELETE FROM account_notices");
  if (state === "empty") return;
  const now = Date.now();
  const day = (offset: number) => {
    const d = new Date(now + offset * DAY);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const add = (
    title: string,
    status: string,
    o: { due?: number; urgent?: boolean; daysAgo?: number; by?: "person" | "assistant" | null } = {},
  ) => {
    const { item } = tracking.track(t.mainChatId, {
      title,
      status,
      urgent: o.urgent,
      dueDate: o.due === undefined ? undefined : day(o.due),
    });
    const then = now - (o.daysAgo ?? 0) * DAY;
    db.query("UPDATE tracking_items SET created_at = ?, updated_at = ?, added_by = ? WHERE id = ?").run(
      then,
      then,
      o.by === undefined ? "assistant" : o.by,
      item.id,
    );
  };
  const notice = (what: "passkey" | "app" | "device", service: string | undefined, sender: string | undefined, daysAgo: number) =>
    tracking.addNotice(t.mainChatId, {
      what,
      service,
      sender,
      source: `seed-${what}`,
      mailId: `seed-${what}`,
      at: now - daysAgo * DAY,
      serious: false,
    });
  notice("passkey", "Example Mail", "no-reply@accounts.mail.example", 1);
  if (state === "full") {
    notice("app", "Example Cloud", "security-notifications@account-services.cloud.example", 3);
    notice("device", undefined, undefined, 4);
    add("Sign the Acme PO", "Anna needs it signed by 5pm", { due: 0, urgent: true });
    add("Pay the gas bill, $68", "Example Gas", { due: 0, daysAgo: 6 });
    add("Reply to Sara about Saturday", "She asked if you're coming.", { due: -2, daysAgo: 5 });
    add(
      "Send the signed permission slip for the three-day class trip to the school office before the coach is booked",
      "Mrs. Alvarez needs it from both parents, with the allergy form and a phone number for the evening.",
      { due: -4, daysAgo: 9 },
    );
    add("Book the vet for Milo", "You added this", { by: "person" });
    add("Order new running shoes", "The blue ones, size 42", { by: "person", daysAgo: 1 });
    add("Renew the passport", "The appointment takes about three weeks.", { due: 40, daysAgo: 10 });
    add("Choose a present for Dad", "His birthday is next month.", { due: 21, daysAgo: 4 });
    add("Ask Lee about the spare key", "He's back from his trip.", { daysAgo: 6, by: "person" });
  }
  const by = state === "first" ? null : "assistant";
  for (const [title, status] of [
    ["Label the coats", "The school asked for names in them."],
    ["Answer Ben about the lamp", "He wanted to know if it's still free."],
    ["Sign up for the first-aid course", "The center had places in the evening group."],
    ["Return the library books", "Three picture books."],
    ["Look at the new bus times", "The morning bus leaves earlier."],
  ] as const)
    add(title, status, { daysAgo: 20, by });
}
