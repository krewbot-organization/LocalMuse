// The month's running hours reach a hosted server in the gateway's answer to its heartbeat and up report
// (`hours: {used, budget}`), and become one of the watched quotas.
import { expect, test } from "bun:test";
import { Gateway, hoursOf, monthlyLimitText } from "../../src/relay/gateway.ts";
import { generateIdentity } from "../../src/relay/signed.ts";

async function gateway(answer: () => Record<string, unknown>) {
  const told: Array<{ used: number; budget: number }> = [];
  let t = 1_800_000_000;
  const g = new Gateway({
    identity: await generateIdentity(),
    url: () => "http://gateway.internal",
    generation: 1,
    now: () => t++,
    onHours: (h) => told.push(h),
    fetch: (async () => Response.json(answer())) as unknown as typeof fetch,
  });
  return { g, told };
}

test("a heartbeat's and an up report's answer with hours tell them; one without leaves them", async () => {
  let body: Record<string, unknown> = { hours: { used: 12.5, budget: 232 } };
  const { g, told } = await gateway(() => body);
  await g.send("lm-heartbeat");
  body = { hours: { used: 13, budget: 256 } };
  await g.send("lm-devices", { dids: [] });
  body = {};
  await g.send("lm-heartbeat");
  expect(told).toEqual([
    { used: 12.5, budget: 232 },
    { used: 13, budget: 256 },
  ]);
});

test("hours that aren't two non-negative numbers are ignored", () => {
  expect(hoursOf({ used: 1, budget: 2 })).toEqual({ used: 1, budget: 2 });
  for (const bad of [undefined, null, 5, { used: "1", budget: 2 }, { used: -1, budget: 2 }, { used: 1 }, { used: 1, budget: Infinity }])
    expect(hoursOf(bad)).toBeUndefined();
});

test('`handOver: "hours"` on a heartbeat or an up report asks for the hand-over, with the reset day when given', async () => {
  let body: Record<string, unknown> = { handOver: "hours", hours: { used: 300, budget: 232, resetsAt: 1_798_761_600 } };
  const asked: unknown[] = [];
  const g = new Gateway({
    identity: await generateIdentity(),
    url: () => "http://gateway.internal",
    generation: 1,
    onHandOver: (w) => asked.push(w),
    fetch: (async () => Response.json(body)) as unknown as typeof fetch,
  });
  await g.send("lm-heartbeat");
  body = { handOver: "hours" };
  await g.send("lm-devices", { dids: [] });
  body = { handOver: "other" };
  await g.send("lm-heartbeat");
  body = {};
  await g.send("lm-heartbeat");
  expect(asked).toEqual([{ reason: "hours", resetsAt: 1_798_761_600 }, { reason: "hours" }]);
});

test("the out-of-hours words are the apps' for a wake refused for the monthly limit", () => {
  expect(monthlyLimitText(Date.UTC(2027, 0, 1) / 1000)).toBe("Monthly limit reached. Resets on Jan 1.");
  expect(monthlyLimitText()).toStartWith("Monthly limit reached");
});

test("a passcode reset asked in a heartbeat's answer is done once, said back until the answer stops asking", async () => {
  let body: Record<string, unknown> = { passcodeReset: "r-1" };
  const claims: Array<Record<string, unknown>> = [];
  let resets = 0;
  let t = 1_800_000_000;
  const g = new Gateway({
    identity: await generateIdentity(),
    url: () => "http://gateway.internal",
    generation: 1,
    now: () => t++,
    onPasscodeReset: () => resets++,
    fetch: (async (_u: unknown, init: RequestInit) => {
      const { jws } = JSON.parse(String(init.body)) as { jws: string };
      claims.push(JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()));
      return Response.json(body);
    }) as unknown as typeof fetch,
  });
  await g.send("lm-heartbeat"); // asked: reset
  await g.send("lm-heartbeat"); // said back; the answer still asks (not taken yet): not again
  body = {};
  await g.send("lm-heartbeat"); // said back, taken
  await g.send("lm-heartbeat"); // nothing to say
  body = { passcodeReset: "r-2" };
  await g.send("lm-heartbeat");
  expect(resets).toBe(2);
  expect(claims.map((c) => c.passcodeReset)).toEqual([undefined, "r-1", "r-1", undefined, undefined]);
});
