// D235: the month's running hours reach a hosted server in the gateway's answer to its heartbeat and up report
// (`hours: {used, budget}`), and become one of D229's watched quotas.
import { expect, test } from "bun:test";
import { Gateway, hoursOf } from "../../src/relay/gateway.ts";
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
