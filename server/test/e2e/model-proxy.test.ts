// The model proxy's outgoing headers: OpenRouter's app attribution goes to OpenRouter and nowhere else.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

const seen: Headers[] = [];
const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    seen.push(new Headers(req.headers));
    await req.arrayBuffer();
    return Response.json({ id: "chatcmpl-fake", object: "chat.completion", choices: [] });
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false, modelUpstream: `http://127.0.0.1:${upstream.port}` });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  upstream.stop(true);
}, 30_000);

/** A model call through the real proxy, holding the dummy credential engines get; the upstream's headers. */
async function callProxy(): Promise<Headers> {
  const { baseUrl, token } = t.app.services.modelAccess.endpoint();
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "test", messages: [] }),
  });
  expect(res.status).toBe(200);
  return seen.at(-1)!;
}

test("OpenRouter requests say which app sent them", async () => {
  await t.host.call("settings.setModel", { provider: "openrouter", token: "sk-or-v1-test-token", model: "test/model" });
  const headers = await callProxy();
  expect(headers.get("http-referer")).toBe("https://www.krewbot.com");
  expect(headers.get("x-openrouter-title")).toBe("KrewBot");
});

test("another provider's requests don't", async () => {
  await t.host.call("settings.setModel", { provider: "openai", token: "sk-test-token-123", model: "gpt-test" });
  const headers = await callProxy();
  expect(headers.get("http-referer")).toBeNull();
  expect(headers.get("x-openrouter-title")).toBeNull();
});
