// Forget's pieces (design §7, step 3): what it matches, and the history stream it rewrites.
import { expect, test } from "bun:test";
import { scrubExport, subjectMatcher } from "../../src/memory/wiki.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
/** A fast-export stream: blobs and commits with exact byte lengths. */
const data = (bytes: Uint8Array) => [enc.encode(`data ${bytes.length}\n`), bytes, enc.encode("\n")];
const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const s = (x: string) => enc.encode(x);

test("a subject is matched as whole words, any case; the memory's own file names aren't subjects", () => {
  const ann = subjectMatcher("Ann")!;
  expect([ann("ann likes tea"), ann("ANN."), ann("annual"), ann("Joanna")]).toEqual([true, true, false, false]);
  expect(subjectMatcher("Dr. Zörbel")!("see dr. zörbel")).toBe(true);
  for (const name of ["memory", "USER.md", "now", "pages", "Soul"]) expect(subjectMatcher(name)).toBeUndefined();
});

test("the history stream: matching lines go, a forgotten page's file goes, untouched bytes stay exactly as they were", () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...s("# SOUL.md\n- calm\n")]);
  const memory = s("# MEMORY.md\n- Zoë Ann's café\n- Likes jazz\n");
  const page = s("Ann: a friend\n- climbs\n");
  const stream = join([
    s("blob\nmark :1\n"),
    ...data(bom),
    s("blob\nmark :2\n"),
    ...data(memory),
    s("blob\nmark :3\n"),
    ...data(page),
    s("reset refs/heads/main\ncommit refs/heads/main\nmark :4\ncommitter K <k@l> 1 +0000\n"),
    ...data(s('Memory from "Ann\'s café"\n')),
    s("M 100644 :1 SOUL.md\nM 100644 :2 MEMORY.md\nM 100644 :3 pages/ann.md\n\n"),
    s("tag v1\nfrom :4\ntagger K <k@l> 1 +0000\n"),
    ...data(s("Empty tag\n")),
  ]);
  const out = scrubExport(stream, subjectMatcher("ann")!, ["pages/ann.md"]);
  const text = dec.decode(out);
  expect(text).toContain("- Likes jazz");
  expect(text).not.toMatch(/Zoë Ann/);
  expect(text).toContain('Memory from "…"');
  expect(text).not.toContain("M 100644 :3 pages/ann.md");
  expect(text).toContain("M 100644 :1 SOUL.md");
  expect(text).toContain("Empty tag");
  // Byte lengths are right (a multibyte line was dropped) and the BOM blob is byte for byte the same.
  const kept = "# MEMORY.md\n- Likes jazz\n";
  expect(text).toContain(`data ${enc.encode(kept).length}\n${kept}`);
  expect(out.indexOf(0xef)).toBeGreaterThan(-1);
  expect(join(data(bom)).every((b, i) => out[out.indexOf(0xef) - `data ${bom.length}\n`.length + i] === b)).toBe(true);
});
