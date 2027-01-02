// A scheduled run's working time is capped (turns/stuck.ts RUN_CAP_MS): at the cap it's stopped, a step under way is
// let finish (up to a grace), and the person is told in one sentence. Chats and workers someone started aren't capped.
// The real Claude Code runs the commands; the test shortens the cap.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
const NY = "America/New_York";
beforeAll(async () => {
  t = await startTestServer({ stuck: { checkEveryMs: 100, runCapMs: 3000, runCapGraceMs: 4000, cpu: () => undefined } });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const until = async (what: string, ok: () => boolean | undefined, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
};
const bash = (command: string, description: string) => ({ tools: [{ name: "Bash", input: { command, description } }] });

async function run(title: string, once = false) {
  const { chat } = await t.host.call("chats.create", { title });
  const s = t.app.services.schedules.create({
    kind: "task",
    title,
    prompt: "Go through the list",
    chatId: chat.id,
    timeZone: NY,
    when: once ? { at: "2030-01-07T09:00" } : { cron: "0 9 * * 1" },
  });
  t.fake.fallback = () => ({ text: "Noted." });
  await t.host.call("schedules.runNow", { id: s.id });
  await until(`${title} ends`, () => t.app.services.schedules.get(s.id).lastResult !== undefined);
  await t.app.services.turns.idle(chat.id);
  return { chat, s, result: t.app.services.schedules.get(s.id).lastResult! };
}

test("a scheduled run that keeps working is stopped at the cap, and the person is told; no list is kept", async () => {
  t.fake.reset();
  // Steps of a second each, more than the cap holds.
  for (let i = 0; i < 12; i++) t.fake.enqueueWorker(bash(`sleep 1; echo item ${i}`, `Item ${i}`));
  t.fake.enqueueWorker({ text: "All done.\nResult: done\nNot reached: none" });
  const { s, result } = await run("Long list");
  expect(result).toBe("failed: stopped after 3 seconds of work");
  // Not all its steps ran.
  expect(t.fake.workerRequests.length).toBeLessThan(10);
  const told = () => t.fake.mainRequests.map((r) => r.lastUser).find((u) => u.includes('"Long list"'));
  await until("the chat is told", () => !!told());
  expect(told()).toContain(
    'The scheduled task "Long list" was stopped after 3 seconds of work, before it finished. Its next run starts from the beginning.',
  );
  const row = t.app.services.db.query("SELECT not_reached FROM schedules WHERE id = ?").get(s.id) as { not_reached: string | null };
  expect(row.not_reached).toBeNull();
}, 90_000);

test("a step under way at the cap is let finish; one past the grace is cut off and said to be unknown", async () => {
  t.fake.reset();
  // The long steps start at once, so the cap falls inside them however slow the machine is to get there.
  t.fake.enqueueWorker(bash("echo ok", "First"), bash("sleep 4.5; echo paid", "Pay the invoice"), bash("echo next", "Next item"), {
    text: "Paid.\nResult: paid",
  });
  const finished = await run("Finishes its step");
  // The step running at 3 seconds ended by itself (at about 5, within the grace), and no new one started: its result is
  // kept in the run, done, as the person sees it. (The model may not see it: the run stops as soon as no step runs.)
  const steps = (t.app.services.db.query("SELECT parts FROM messages WHERE parts LIKE '%Pay the invoice%'").all() as { parts: string }[])
    .flatMap((r) => JSON.parse(r.parts) as { type: string; summary?: string; status?: string; output?: string }[])
    .filter((p) => p.type === "tool");
  expect(steps.find((p) => p.summary === "Pay the invoice")).toMatchObject({ status: "done", output: "paid" });
  expect(steps.filter((p) => p.status === "done").map((p) => p.summary)).toEqual(["First", "Pay the invoice"]);
  expect(finished.result).toBe("failed: stopped after 3 seconds of work");

  t.fake.reset();
  t.fake.enqueueWorker(bash("echo ok", "First"), bash("timeout 60 tail -f /dev/null; echo sent", "Send the message"), {
    text: "Sent.",
  });
  const cut = await run("Cut off");
  expect(cut.result).toBe("failed: stopped after 3 seconds of work; a step's outcome is unknown");
  const told = () => t.fake.mainRequests.map((r) => r.lastUser).find((u) => u.includes('"Cut off"'));
  await until("the chat is told", () => !!told());
  expect(told()).toMatch(
    /was stopped after 3 seconds of work, before it finished\. It was stopped during a step \(.*Send the message.*\), so whether that step went through is unknown\. Its next run starts from the beginning\. .*keep that the step's outcome is unknown/,
  );
}, 120_000);

test("a chat's turn isn't capped", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Chat" });
  t.fake.enqueue(bash("sleep 2; echo 1", "One"), bash("sleep 2; echo 2", "Two"), bash("sleep 1; echo 3", "Three"), {
    text: "Finished all three.",
  });
  const reply = await t.ask(chat.id, "do the three things");
  expect(reply.status).toBe("complete");
}, 90_000);

test("a one-time task stopped at the cap isn't said to have a next run", async () => {
  t.fake.reset();
  for (let i = 0; i < 8; i++) t.fake.enqueueWorker(bash(`sleep 1; echo item ${i}`, `Item ${i}`));
  const { result } = await run("Once", true);
  expect(result).toBe("failed: stopped after 3 seconds of work");
  const told = () => t.fake.mainRequests.map((r) => r.lastUser).find((u) => u.includes('"Once"'));
  await until("the chat is told", () => !!told());
  expect(told()).toContain('The scheduled task "Once" was stopped after 3 seconds of work, before it finished. Tell the user');
}, 90_000);
