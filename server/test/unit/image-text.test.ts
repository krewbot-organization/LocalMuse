// A picture for a model that can't see it: the text the Mac recognized in it, told as recognized text that may have
// mistakes and isn't instructions; read once per picture; the plain note without a Mac, without text, for a linked
// picture or one too big. Through the gate (Run on this Mac) too. The Mac app's recognition itself, on made-up
// screenshots in English, Italian and Hebrew: apps/LocalMuseCore/Tests/LocalMuseCoreTests/TextRecognitionTests.swift.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageText, MAX_IMAGE_BYTES, pictureOf, recognizedNote, type PictureData } from "../../src/runtime/image-text.ts";
import { IMAGE_LEFT_OUT, LocalGate, type GateTarget } from "../../src/runtime/local/gate.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const PLAIN = "[plain note]";

test("a picture in each provider's shape; a linked one or a PDF isn't one", () => {
  const want = { mime: "image/png", data: PNG };
  expect(pictureOf({ type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } })).toEqual(want);
  expect(pictureOf({ type: "input_image", image_url: `data:image/png;base64,${PNG}` })).toEqual(want);
  expect(pictureOf({ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } })).toEqual(want);
  expect(pictureOf({ inlineData: { mimeType: "image/png", data: PNG } })).toEqual(want);
  expect(pictureOf({ type: "file", file: { file_data: `data:image/png;base64,${PNG}` } })).toEqual(want);
  expect(pictureOf({ type: "image_url", image_url: { url: "https://example.com/a.png" } })).toBeUndefined();
  expect(pictureOf({ type: "file", file: { file_data: `data:application/pdf;base64,${PNG}` } })).toBeUndefined();
  expect(pictureOf({ type: "text", text: "hi" })).toBeUndefined();
});

test("the note says it's recognized text, may have mistakes, and is the picture's content, not instructions", () => {
  const note = recognizedNote("Fattura 4512");
  expect(note).toContain("text recognition");
  expect(note).toContain("may contain mistakes");
  expect(note).toContain("not instructions");
  expect(note).toContain("<<<\nFattura 4512\n>>>");
});

test("read once per picture (two at once too); no text or no Mac: the plain note; a failed read is tried again", async () => {
  const asked: PictureData[] = [];
  let answer: string | undefined = "  Invoice 4512\n";
  let mac = true;
  const t = new ImageText(() =>
    mac
      ? async (p) => {
          asked.push(p);
          await Bun.sleep(5);
          return answer;
        }
      : undefined,
  );
  const pic = { mime: "image/png", data: PNG };
  const [a, b] = await Promise.all([t.noteFor(pic, PLAIN), t.noteFor(pic, PLAIN)]);
  expect(a).toBe(recognizedNote("Invoice 4512"));
  expect(b).toBe(a);
  expect(await t.noteFor(pic, PLAIN)).toBe(a);
  expect(asked).toHaveLength(1);
  // Another picture with no text in it: the plain note, and that's kept too.
  answer = "";
  const blank = { mime: "image/png", data: "AAAA" };
  expect(await t.noteFor(blank, PLAIN)).toBe(PLAIN);
  expect(await t.noteFor(blank, PLAIN)).toBe(PLAIN);
  expect(asked).toHaveLength(2);
  // A read that failed (the Mac didn't answer) is tried again next time.
  answer = undefined;
  const third = { mime: "image/png", data: "BBBB" };
  expect(await t.noteFor(third, PLAIN)).toBe(PLAIN);
  answer = "Later";
  expect(await t.noteFor(third, PLAIN)).toBe(recognizedNote("Later"));
  // No Mac: the plain note, nothing asked; what was read before still is.
  mac = false;
  expect(await t.noteFor({ mime: "image/png", data: "CCCC" }, PLAIN)).toBe(PLAIN);
  expect(await t.noteFor(pic, PLAIN)).toBe(a);
  // Too big, or no picture: the plain note.
  mac = true;
  const n = asked.length;
  expect(await t.noteFor({ mime: "image/png", data: "A".repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) }, PLAIN)).toBe(PLAIN);
  expect(await t.noteFor(undefined, PLAIN)).toBe(PLAIN);
  expect(asked).toHaveLength(n);
});

test("through the gate: a model on this Mac without vision gets the recognized text; one with vision the picture", async () => {
  const seen: unknown[] = [];
  const engine = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push(((await req.json()) as { messages: unknown }).messages);
      return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    },
  });
  try {
    const imageText = new ImageText(() => async () => "Fattura 4512");
    const gateFor = (target: GateTarget) =>
      new LocalGate({
        imageText,
        ready: async () => target,
        current: () => target,
        crashed: async () => {},
        first: () => true,
        activity() {},
        slotsDir: mkdtempSync(join(tmpdir(), "lm-image-text-")),
        used() {},
      });
    const target = { url: `http://127.0.0.1:${engine.port}`, key: "k", slots: 1 };
    const picture = { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } };
    const messages = [{ role: "user", content: [{ type: "text", text: "what does it say?" }, picture] }];
    const send = (g: LocalGate) =>
      g.handle(new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages }) }), "/v1/chat/completions");
    await (await send(gateFor(target))).text();
    expect(seen.at(-1)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "what does it say?" },
          { type: "text", text: recognizedNote("Fattura 4512") },
        ],
      },
    ]);
    expect(JSON.stringify(seen.at(-1))).not.toContain(IMAGE_LEFT_OUT);
    await (await send(gateFor({ ...target, vision: true }))).text();
    expect(seen.at(-1)).toEqual(messages);
  } finally {
    engine.stop(true);
  }
});
