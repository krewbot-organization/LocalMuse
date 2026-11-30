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
