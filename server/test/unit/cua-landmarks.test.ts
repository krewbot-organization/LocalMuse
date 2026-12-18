import { expect, test } from "bun:test";
import { PNG } from "pngjs";
import { landmarks } from "../../src/mac/cua-landmarks.ts";

test("visual hints give PNG pixel centers without joining unrelated shapes or suggesting empty centers", () => {
  const png = new PNG({ width: 200, height: 100 });
  function rect(x: number, y: number, w: number, h: number, color: number[]) {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) png.data.set([...color, 255], (j * 200 + i) * 4);
  }
  rect(30, 40, 25, 25, [0, 122, 255]);
  rect(118, 22, 18, 18, [37, 200, 53]);
  rect(70, 50, 24, 24, [255, 0, 0]);
  rect(77, 57, 10, 10, [255, 255, 255]);
  rect(0, 0, 6, 6, [0, 0, 255]);
  const data = PNG.sync.write(png).toString("base64");
  expect(landmarks(data, 200, 100)).toEqual(["blue 25x25 center (x=42, y=52)", "green 18x18 center (x=127, y=31)"]);
  expect(landmarks(data, 100, 50)).toEqual([]);
  expect(landmarks(data.slice(0, 90), 200, 100)).toEqual([]);
  expect(landmarks(data, 10000, 10000)).toEqual([]);
});
