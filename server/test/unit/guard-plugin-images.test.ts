// The guard plugin's image hooks on a provider OpenCode reaches itself (the free models): a call refused for its image
// goes again with the note, the model is remembered, and nothing else changes. End to end with the real OpenCode:
// test/e2e/model-server-images.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARD_PLUGIN_SOURCE, IMAGE_REFUSED_NOTE } from "../../src/runtime/opencode/guard-plugin.ts";

type Hook = (e: Record<string, unknown>) => Promise<void>;
const dir = mkdtempSync(join(tmpdir(), "krewbot-plugin-images-"));
const saved = { fetch: globalThis.fetch, provider: process.env.KREWBOT_OPENCODE_PROVIDER };
/** What the stand-in provider got, and how it answers a call with an image in it. */
let sent: string[] = [];
/** What the plugin asked KrewBot's bridge, and what a summary check answers. */
let bridge: Array<Record<string, unknown>> = [];
let summaryAnswer: object = {};
/** What the bridge answers for a picture (/image-text): the text KrewBot's Mac recognized in it, or nothing. */
let imageNote: string | undefined;
let refusal = {
  status: 500,
  text: JSON.stringify({
    error: { message: "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj" },
  }),
};

async function load(provider: string) {
  process.env.KREWBOT_OPENCODE_PROVIDER = provider;
  const file = join(dir, `${provider}.js`);
  writeFileSync(file, GUARD_PLUGIN_SOURCE);
  const hooks = new Map<string, Hook>();
  const hook = async (name: string, fn: Hook) => void hooks.set(name, fn);
  const { default: plugin } = await import(`${file}?${Date.now()}`);
  await plugin.setup({ model: { transform: async () => {} }, tool: { hook }, shell: { hook }, session: { hook } });
  return hooks;
}

beforeAll(() => {
  globalThis.fetch = (async (input: string | Request, init?: RequestInit) => {
    const r = input instanceof Request ? input : new Request(input, init);
    if (r.url.startsWith("http://bridge.invalid")) {
      const asked = (await r.json()) as Record<string, unknown>;
      bridge.push(asked);
      if (r.url.endsWith("/image-text")) return Response.json(imageNote ? { note: imageNote } : {});
      return Response.json(r.url.endsWith("/summary") && !asked.retried ? summaryAnswer : {});
    }
    const body = await r.text();
    sent.push(body);
    return /image/.test(body) && !body.includes(IMAGE_REFUSED_NOTE)
      ? new Response(refusal.text, { status: refusal.status })
      : Response.json({ ok: true });
  }) as unknown as typeof fetch;
  process.env.KREWBOT_BRIDGE = "http://bridge.invalid";
});
afterAll(() => {
  globalThis.fetch = saved.fetch;
  process.env.KREWBOT_OPENCODE_PROVIDER = saved.provider;
  rmSync(dir, { recursive: true, force: true });
});

const request = (url: string, body: object) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer theirs" },
    body: JSON.stringify(body),
  });

/** One model call as OpenCode makes it: the request hook, the provider's answer, the response hook. */
async function call(hooks: Map<string, Hook>, req: Request) {
  const e: Record<string, unknown> = { request: req, kind: "chat", sessionID: "s" };
  await hooks.get("http.request")!(e);
  const out = e.request as Request;
  const body = await out.clone().text();
  sent.push(body);
  e.response =
    /image/.test(body) && !body.includes(IMAGE_REFUSED_NOTE)
      ? new Response(refusal.text, { status: refusal.status })
      : Response.json({ ok: true });
  await hooks.get("http.response")!(e);
  return e.response as Response;
}

const png = "data:image/png;base64,iVBORw0KGgo=";
const shapes: Array<[string, string, object]> = [
  [
    "OpenAI chat, a person's picture",
    "https://opencode.ai/zen/v1/chat/completions",
    {
      model: "a",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this?" },
            { type: "image_url", image_url: { url: png } },
          ],
        },
      ],
    },
  ],
  [
    "OpenAI responses",
    "https://opencode.ai/zen/v1/responses",
    { model: "b", input: [{ role: "user", content: [{ type: "input_image", image_url: png }] }] },
  ],
  [
    "Anthropic, an image in a tool's result",
    "https://opencode.ai/zen/v1/messages",
    {
      model: "c",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "t",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBO" } }],
            },
          ],
        },
      ],
    },
  ],
  [
    "Google, inline data",
    "https://opencode.ai/zen/v1/models/d:streamGenerateContent",
    { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "iVBO" } }] }] },
  ],
  [
    "a file that is an image",
    "https://opencode.ai/zen/v1/chat/completions",
    { model: "e", messages: [{ role: "user", content: [{ type: "file", file: { filename: "s.png", file_data: png } }] }] },
  ],
];

test.each(shapes)("%s: refused once for the image, sent again with the note, then the note from the start", async (_name, url, body) => {
  const hooks = await load("opencode");
  sent = [];
  const res = await call(hooks, request(url, body));
  expect(res.ok).toBe(true);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain(IMAGE_REFUSED_NOTE);
  expect(sent[1]).not.toContain("iVBO");
  // The same model's next call (an old chat with the picture in it): no refusal, one call.
  sent = [];
  expect((await call(hooks, request(url, body))).ok).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(IMAGE_REFUSED_NOTE);
});

test("a picture with text KrewBot's Mac can read: its text in the image's place, the picture sent to the bridge once", async () => {
  const hooks = await load("opencode-text");
  const note = "[A picture was here. … <<<\nInvoice 4512\n>>>]";
  imageNote = note;
  try {
    sent = [];
    bridge = [];
    const [, url, body] = shapes[0]!;
    expect((await call(hooks, request(url, body))).ok).toBe(true);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!).messages[0].content[1]).toEqual({ type: "text", text: note });
    const asked = bridge.filter((b) => "part" in b);
    expect(asked).toEqual([{ part: { type: "image_url", image_url: { url: png } } }]);
  } finally {
    imageNote = undefined;
  }
});

test("an error about something else, a rate limit, a call without images and another model: passed on as they are", async () => {
  const hooks = await load("opencode");
  const [, url, body] = shapes[0]!;
  refusal = { status: 500, text: '{"error":{"message":"the server is overloaded"}}' };
  sent = [];
  expect((await call(hooks, request(url, body))).status).toBe(500);
  refusal = { status: 429, text: '{"error":{"message":"too many image requests"}}' };
  expect((await call(hooks, request(url, body))).status).toBe(429);
  expect(sent).toHaveLength(2);
  refusal = { status: 500, text: '{"error":{"message":"image input is not supported"}}' };
  sent = [];
  expect((await call(hooks, request(url, { model: "a", messages: [{ role: "user", content: "hi" }] }))).ok).toBe(true);
  expect(sent).toHaveLength(1);
  // Model "a" refused images; model "z" on the same address is its own.
  await call(hooks, request(url, body));
  sent = [];
  await call(hooks, request(url, { ...body, model: "z" }));
  expect(sent).toHaveLength(2);
});

test("Run on this Mac gets no image hooks: its queue knows whether the model reads images", async () => {
  const hooks = await load("mac-local");
  expect(hooks.has("http.request")).toBe(false);
  expect(hooks.has("http.response")).toBe(false);
});

test("an error about one image (too big, unreadable) and an image_generation tool: passed on, the model not marked", async () => {
  const hooks = await load("opencode");
  const [, url, body] = shapes[0]!;
  for (const message of ["image exceeds 5 MB maximum", "Could not process image", "Invalid image URL"]) {
    refusal = { status: 400, text: JSON.stringify({ error: { message } }) };
    sent = [];
    expect((await call(hooks, request(url, body))).status).toBe(400);
    expect(sent).toHaveLength(1);
  }
  // Not remembered: the next call goes with its image.
  refusal = { status: 500, text: '{"error":{"message":"the server is overloaded"}}' };
  sent = [];
  await call(hooks, request(url, body));
  expect(sent[0]).toContain("iVBO");
  // A model that refused images, offered an image_generation tool: the tool stays as it is.
  refusal = { status: 500, text: '{"error":{"message":"image input is not supported"}}' };
  const tools = { ...body, tools: [{ type: "image_generation" }] };
  sent = [];
  await call(hooks, request(url, tools));
  expect(JSON.parse(sent.at(-1)!).tools).toEqual([{ type: "image_generation" }]);
});

test("a summary refused for its image: sent again with the note, and its check (and retry) gets the request without it", async () => {
  const hooks = await load("opencode");
  const [, url, body] = shapes[0]!;
  refusal = { status: 500, text: '{"error":{"message":"image input is not supported"}}' };
  summaryAnswer = { retry: JSON.stringify({ ...body, max_tokens: 9 }) };
  bridge = [];
  sent = [];
  const e: Record<string, unknown> = {
    request: request(url, body),
    kind: "compaction",
    sessionID: "s",
    model: { providerID: "opencode", id: "a" },
  };
  await hooks.get("http.request")!(e);
  sent.push(await (e.request as Request).clone().text());
  e.response = new Response(refusal.text, { status: 500 });
  await hooks.get("http.response")!(e);
  const checked = bridge.find((b) => typeof b.request === "string")!;
  expect(checked.request).toContain(IMAGE_REFUSED_NOTE);
  expect(checked.request).not.toContain("iVBO");
  summaryAnswer = {};
});
