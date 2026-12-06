// The agent and the user's attachments (decided 2026-11-25): it lists them freely and deletes one only on the
// user's approval, each time; the Library then no longer has it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t.stop();
});

test("the agent lists attachments; deleting one waits for the user's approval, then it's gone", async () => {
  const a = await t.app.services.attachments.save(new Blob(["jpeg bytes"]), "Photo 2026-11-25 at 01.45.12.jpeg", "image/jpeg");
  const file = t.app.services.attachments.filePath(a.id);
  const del = { name: "mcp__krewbot__attachment_delete", input: { id: a.id } };

  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__attachments_list", input: {} }] }, (req) => ({ text: req.toolResults[0]!.text }));
  const listed = textOf(await t.ask(t.mainChatId, "what did I attach?"));
  expect(listed).toContain(`[${a.id}] Photo 2026-11-25 at 01.45.12.jpeg, photo, 1 KB, sent `);

  t.fake.enqueue({ tools: [del] }, (req) => ({ text: req.toolResults[0]!.text }));
  const reply = textOf(await t.ask(t.mainChatId, "delete that photo"));
  expect(reply).toMatch(/queued as #\d+/);
  expect(existsSync(file)).toBe(true); // not before the approval
  const id = Number(reply.match(/#(\d+)/)![1]);
  const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((x) => x.id === id)!;
  expect(card.tool).toBe("attachment_delete");
  expect(card.kind).toBe("delete-attachments");
  expect(card.action).toContain("Delete the attachment “Photo 2026-11-25 at 01.45.12.jpeg” (photo, 1 KB, sent ");

  t.fake.enqueue(
    (req) => {
      expect(req.lastUser).toContain(`#${id} approved, do it now`);
      return { tools: [del] };
    },
    (req) => ({ text: req.toolResults[0]!.text }),
  );
  const changed = t.host.waitFor((e) => e.type === "library.changed", 60_000);
  const done = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Deleted"),
    60_000,
  );
  await t.host.call("approvals.decide", { id, decision: "approve" });
  await done;
  await changed;
  expect(existsSync(file)).toBe(false);
  expect((await t.host.call("library.list", {})).items.some((i) => i.id === `att:${a.id}`)).toBe(false);

  // Gone: a second delete says so, without a card.
  t.fake.enqueue({ tools: [del] }, (req) => ({ text: req.toolResults[0]!.text }));
  expect(textOf(await t.ask(t.mainChatId, "again"))).toContain(`No attachment ${a.id}`);
}, 90_000);
