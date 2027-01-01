// In a scheduled task, a command KrewBot can't read goes back to the agent instead of asking (owner 2027-01-01): not run,
// with how to write it; the second in a row is skipped, and the report says so. Anything else that asks still asks.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { UNREADABLE_BACK, UNREADABLE_SKIP } from "../../src/turns/turn-runner.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const bash = (command: string) => ({ name: "Bash", input: { command } });
// Harmless, but the program is in a variable: which one runs can't be read.
const UNREADABLE = "X=ls; $X -la";
const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals;

/** A scheduled task whose run makes these Bash calls, one per step; what each call's result said, in order. */
async function scheduledRun(title: string, commands: string[]): Promise<string[]> {
  t.fake.enqueue({
    tools: [
      {
        name: "mcp__krewbot__create_schedule",
        input: { kind: "task", title, prompt: "Look for new contests and save notes", at: "2099-01-01T09:00" },
      },
    ],
  });
  t.fake.enqueue({ text: "Set up." });
  await t.ask(t.mainChatId, "set it up");
  const s = (await t.host.call("schedules.list", {})).schedules.find((x) => x.title === title)!;
  t.fake.enqueueWorker(...commands.map((c) => ({ tools: [bash(c)] })), (req) => ({ text: `Report: ${req.toolResults[0]!.text}` }));
  t.fake.enqueue({ text: "Told." });
  t.app.services.schedules.runNow(s.id);
  await until("the run's report", () => t.fake.workerRequests.length >= commands.length + 1, 60_000);
  return t.fake.workerRequests.slice(1, commands.length + 1).map((r) => r.toolResults[0]!.text);
}

test("the first unreadable command goes back with a hint, the second in a row is skipped; neither runs nor asks", async () => {
  const before = (await pending()).length;
  const results = await scheduledRun("Back", [UNREADABLE, UNREADABLE, "ls", UNREADABLE]);
  expect(results[0]).toContain(UNREADABLE_BACK);
  expect(results[1]).toContain(UNREADABLE_SKIP);
  // A command that ran ends the step: the next unreadable one gets the hint again.
  expect(results[3]).toContain(UNREADABLE_BACK);
  expect((await pending()).length).toBe(before);
}, 120_000);

test("after five hints in a run, only the skip: a model alternating a harmless command with an unreadable one stops", async () => {
  // Each command differs, so the repeat guard (the same call again and again) doesn't stop it first.
  const steps = Array.from({ length: 7 }, (_, k) => [`ls -d /tmp/a${k}`, `${UNREADABLE} /tmp/b${k}`]).flat();
  const results = await scheduledRun("Capped", steps);
  const unreadable = results.filter((_, k) => k % 2 === 1);
  expect(unreadable.slice(0, 5).every((r) => r.includes(UNREADABLE_BACK))).toBe(true);
  expect(unreadable.slice(5).every((r) => r.includes(UNREADABLE_SKIP))).toBe(true);
}, 120_000);

test("a command that also asks for something else, or sources a file, still gets its card", async () => {
  const before = (await pending()).length;
  const results = await scheduledRun("Mixed", [`${UNREADABLE}; git push origin main`, ". ./env.sh"]);
  for (const r of results) expect(r).toMatch(/queued as #\d+/);
  expect((await pending()).length).toBe(before + 2);
}, 120_000);

test("in a normal chat an unreadable command still asks", async () => {
  t.fake.enqueue({ tools: [bash(UNREADABLE)] }, (req) => ({ text: `Result: ${req.toolResults[0]!.text}` }));
  const reply = textOf(await t.ask(t.mainChatId, "list the folder"));
  expect(reply).toMatch(/queued as #\d+/);
  expect(reply).not.toContain(UNREADABLE_BACK);
}, 60_000);
