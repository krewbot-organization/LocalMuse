// Shapes seen in vendors' logos (Composio's, 2026-11-15) that are safe, and the lines that stay closed.
import { expect, test } from "bun:test";
import { cleanSvg } from "../../src/apps/svg.ts";

const svg = (s: string) => cleanSvg(new TextEncoder().encode(s));
const BODY = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="M0 0h16v16z" fill="#06f"/></svg>';

test("the standard SVG 1.1 doctype is accepted and not written back out", () => {
  const out = svg(
    `<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${BODY}`,
  );
  expect(out).toBeDefined();
  expect(out!.svg).not.toContain("DOCTYPE");
});

test("any other doctype still rejects (an internal subset could define entities)", () => {
  expect(svg(`<!DOCTYPE svg [<!ENTITY x "y">]>${BODY}`)).toBeUndefined();
  expect(svg(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://evil.example/x.dtd">${BODY}`)).toBeUndefined();
});

test("vector-effect, mask-type and an xmlns:svg declaration are fine", () => {
  expect(
    svg(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" width="16" height="16"><defs><mask id="m" style="mask-type:luminance"><rect width="16" height="16" fill="#fff"/></mask></defs><path d="M0 0h16" stroke="#000" vector-effect="non-scaling-stroke" mask="url(#m)"/></svg>',
    ),
  ).toBeDefined();
  expect(svg('<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://evil.example/" width="16" height="16"/>')).toBeUndefined();
});

test("a crafted value can't stall the server: long digit or space runs reject at once", () => {
  const digits = "1".repeat(60_000);
  const spaces = " ".repeat(60_000);
  const crafted = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect stroke-width="${digits}x"/></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect fill="rgb(${spaces}x"/></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect style="fill:x${spaces}y"/></svg>`,
  ];
  for (const s of crafted) {
    const start = performance.now();
    expect(svg(s)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(500);
  }
});

test("ordinary numbers, colors and styles still pass", () => {
  const out = svg(
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="1.5e1" height="16." stroke-width=".5px" fill="rgb( 1, 2, 3 )" style="stroke: #fff ; stroke-width : 2 ;opacity:50%"/></svg>',
  );
  expect(out).toBeDefined();
});
