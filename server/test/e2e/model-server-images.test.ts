// A model that can't read images, end to end: the real OpenCode and its guard plugin, through KrewBot's model proxy, to
// a stand-in llama-server started without its mmproj. Seen on a free model (whose list said it reads images): after one
// screenshot, every later call of the chat was refused with "image input is not supported".
// A call refused for its image is sent again with a note in its place, and the model's later calls get the note from
// the start. The guard plugin does it for every provider but Run on this Mac, so this covers the free models' path too
// (their address can't be pointed at a stand-in); its parts are test/unit/guard-plugin-images.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_REFUSED_NOTE } from "../../src/runtime/opencode/guard-plugin.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const REFUSAL = "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj";
const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "text-only" };

/** Each chat call the stand-in got: whether it held an image, whether it held the note, and whether it was refused. */
const calls: Array<{ image: boolean; note: boolean; refused: boolean; last: string }> = [];
/** The screenshot to read with OpenCode's read tool, when a message asks for it. */
let shot = "";

const stream = (deltas: object[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const delta of deltas) c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: null, delta }] }));
        const tool = deltas.some((d) => "tool_calls" in d);
        c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: tool ? "tool_calls" : "stop", delta: {} }] }));
        c.enqueue(chunk({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }));
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

const server = Bun.serve({
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "text-only" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }>; stream?: boolean };
    const raw = JSON.stringify(body.messages);
    const image = /"type":"image_url"|data:image\//.test(raw);
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const last = JSON.stringify(lastUser?.content ?? "");
    calls.push({ image, note: raw.includes(IMAGE_REFUSED_NOTE.slice(0, 40)), refused: image, last });
    // llama-server without its mmproj: the whole call, as it answers it (HTTP 500 and its error object).
    if (image) return Response.json({ error: { code: 500, message: REFUSAL, type: "server_error" } }, { status: 500 });
    const toolDone = body.messages.at(-1)?.role === "tool";
    if (last.includes("read the screenshot") && !toolDone)
      return stream([
        {
          role: "assistant",
          tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: shot }) } }],
        },
      ]);
    return stream([{ role: "assistant", content: "Answered." }]);
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "text-only" });
  shot = join(t.dirs.userDir, "workspace", "Screenshot.png");
  writeFileSync(shot, PNG);
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
}, 30_000);

test("a picture a model can't read: the call goes again with the note, and the chat keeps working", async () => {
  const picture = await t.app.services.attachments.save(new Blob([PNG]), "photo.png", "image/png");
  const { chat } = await t.host.call("chats.create", { title: "Picture" });
  const reply = await t.ask(chat.id, "what is this?", { attachmentIds: [picture.id] });
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe("Answered.");
  // Refused once for the image, then sent with the note in its place.
  expect(calls.map((c) => [c.image, c.note])).toEqual([
    [true, false],
    [false, true],
  ]);
  // The picture stays in the chat's history: the next call has the note from the start, and isn't refused.
  calls.length = 0;
  const next = await t.ask(chat.id, "go on");
  expect(next.status).toBe("complete");
  expect(calls.map((c) => [c.image, c.note])).toEqual([[false, true]]);
  // A chat stuck before the update (v1.7.5: every call refused): its next call is refused once for the picture in its
  // history, then works. Another model stands in for one not known yet; the chat's history is OpenCode 2.3.2's, as then.
  await t.host.call("settings.setModel", { provider: "model-server", model: "text-only-2" });
  calls.length = 0;
  const stuck = await t.ask(chat.id, "and now?");
  expect(stuck.status).toBe("complete");
  expect(calls.map((c) => [c.image, c.note])).toEqual([
    [true, false],
    [false, true],
  ]);
  await t.host.call("settings.setModel", { provider: "model-server", model: "text-only" });
}, 180_000);

test("a screenshot read with a tool: the same, and every later call of that model gets the note", async () => {
  calls.length = 0;
  const { chat } = await t.host.call("chats.create", { title: "Screenshot" });
  const reply = await t.ask(chat.id, "read the screenshot and explain the error");
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe("Answered.");
  // OpenCode sends the read's image in a person's message after the tool's result. Refused at most once (none when
  // the first test taught it the model), and the answer came from the call with the note.
  expect(calls.filter((c) => c.refused).length).toBeLessThanOrEqual(1);
  expect(calls.at(-1)!.note).toBe(true);
  expect(calls.at(-1)!.image).toBe(false);
}, 120_000);
