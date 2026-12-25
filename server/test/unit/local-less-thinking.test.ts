// A reply cut off while thinking is asked again only where the model thinks less that way. Chat templates differ: some
// turn thinking off with a switch (and refuse a level with it), some take "none" as a level, some have neither, and
// there llama-server leaves the level out, so the template's own (higher) default would apply. Each engine below
// renders a short request as its template would: the gate asks again only when the retry's fields render differently
// and that difference is thinking off.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGate, type GateTarget } from "../../src/runtime/local/gate.ts";

type Kw = Record<string, unknown>;
/** A template: its levels (as llama-server's caps list them), and how it renders a level and the off switch. */
interface Template {
  levels: string[];
  /** The level llama-server is started with (the list's reasoningEffort). */
  started?: string;
  render(kw: Kw): string;
}

// Thinking off with a switch; a level with the switch off is refused (as one family's template raises).
const strictSwitch: Template = {
  levels: ["low", "high", "xhigh"],
  started: "high",
  render(kw) {
    if (kw.enable_thinking === false && kw.reasoning_effort !== undefined && kw.reasoning_effort !== "off") throw new Error("conflict");
    return kw.enable_thinking === false ? "effort off; <think></think>" : `effort ${String(kw.reasoning_effort ?? "high")}; <think>`;
  },
};
// No switch, "none" is a level (thinking effort 0).
const noneLevel: Template = {
  levels: ["none", "low", "medium", "high"],
  started: "medium",
  render: (kw) => `effort ${String(kw.reasoning_effort ?? "high")}`,
};
// No switch, no "none": left out, the level falls back to the template's own default, higher than the list's.
const neither: Template = {
  levels: ["low", "high", "max"],
  started: "low",
  render(kw) {
    if (kw.reasoning_effort === "none") throw new Error("must be low, high or max");
    return `effort ${String(kw.reasoning_effort ?? "high")}`;
  },
};
// Thinking already off at start: the retry's fields render the same.
const alreadyOff: Template = { levels: [], render: () => "<think></think>" };

const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) void s.stop(true);
});

/** An engine rendering with `t` as llama-server does (its own handling of reasoning_effort), or as oMLX's tokenize. */
function engine(t: Template, omlx = false, failFirst = 0) {
  const renders: Kw[] = [];
  let fail = failFirst;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (fail > 0) {
        fail--;
        return new Response("busy", { status: 503 });
      }
      if (path === "/props") return Response.json({ chat_template_caps: { reasoning_effort_levels: t.levels } });
      const body = (await req.json()) as Kw;
      let kw: Kw = { ...(t.started && !omlx ? { reasoning_effort: t.started } : {}), ...((body.chat_template_kwargs as Kw) ?? {}) };
      if (!omlx && typeof body.reasoning_effort === "string") {
        const e = body.reasoning_effort;
        if (e === "none" || e === "off") {
          kw = { ...kw, enable_thinking: false };
          if (!t.levels.includes(e)) delete kw.reasoning_effort;
          else kw.reasoning_effort = e;
        } else kw.reasoning_effort = e;
      }
      renders.push(kw);
      try {
        const prompt = t.render(kw);
        return path === "/apply-template" ? Response.json({ prompt }) : Response.json({ tokens: [...prompt].map((c) => c.charCodeAt(0)) });
      } catch (err) {
        return Response.json({ error: { message: String(err) } }, { status: 400 });
      }
    },
  });
  servers.push(server);
  const target: GateTarget = {
    url: `http://127.0.0.1:${server.port}`,
    key: "k",
    slots: 1,
    ...(omlx ? { omlx: { id: "q", publicId: "m", context: 65536 } } : {}),
  };
  return { target, renders };
}

function gate(target: GateTarget) {
  return new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity: () => {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-less-")),
    used() {},
  });
}

const request = { model: "m", messages: [{ role: "user", content: "Plan the week." }], stream: true };

test("a template with an off switch that refuses a level with it: asked again with thinking off and no level", async () => {
  const e = engine(strictSwitch);
  const body = await gate(e.target).lessThinking(request);
  expect(body).toMatchObject({ reasoning_effort: "none", chat_template_kwargs: { enable_thinking: false } });
  expect((body!.chat_template_kwargs as Kw).reasoning_effort).toBeUndefined();
});

test('a template that takes "none" as a level (no switch): asked again', async () => {
  expect(await gate(engine(noneLevel).target).lessThinking(request)).toMatchObject({ reasoning_effort: "none" });
});

test("a template with neither (the level would fall back to a higher default): not asked again", async () => {
  expect(await gate(engine(neither).target).lessThinking(request)).toBeUndefined();
});

test("thinking already off: the retry would be the same request, not asked again", async () => {
  expect(await gate(engine(alreadyOff).target).lessThinking(request)).toBeUndefined();
});

test("oMLX: only the template's switch; asked again where it changes the prompt, not where the template has none", async () => {
  const on = engine(strictSwitch, true);
  const body = await gate(on.target).lessThinking(request);
  expect(body).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
  expect(body).not.toHaveProperty("reasoning_effort");
  expect(await gate(engine(noneLevel, true).target).lessThinking(request)).toBeUndefined();
});

test("checked once per model and thinking settings; lamq never; ds4-server always", async () => {
  const e = engine(strictSwitch);
  const g = gate(e.target);
  await g.lessThinking(request);
  const n = e.renders.length;
  await g.lessThinking({ ...request, messages: [{ role: "user", content: "Another message." }] });
  expect(e.renders.length).toBe(n);
  expect(await gate({ ...e.target, lamq: true }).lessThinking(request)).toBeUndefined();
  expect(await gate({ ...e.target, ds4: {} }).lessThinking(request)).toMatchObject({ think: false, reasoning_effort: "none" });
});

test("an engine that didn't answer the check says nothing about the template: no retry this time, checked again next", async () => {
  const e = engine(strictSwitch, false, 1);
  const g = gate(e.target);
  expect(await g.lessThinking(request)).toBeUndefined();
  expect(await g.lessThinking(request)).toMatchObject({ chat_template_kwargs: { enable_thinking: false } });
});
