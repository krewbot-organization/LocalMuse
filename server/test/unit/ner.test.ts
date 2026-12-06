// The NER model's part of redaction (design §21, "Redaction"): its tokens joined into names, and no load (the upload
// waits) while free memory is low.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { names, NER_MIN_FREE_BYTES, NER_MODEL, nerFinder } from "../../src/telemetry/ner.ts";

test("tokens join into names: word pieces into their word, following words of the same kind; O and MISC left out", () => {
  const tok = (entity: string, word: string, index: number) => ({ entity, word, index });
  expect(
    names([
      tok("O", "Ieri", 1),
      tok("B-PER", "Giulia", 2),
      tok("I-PER", "Ne", 3),
      tok("O", "##ri", 4), // a piece takes its word's label, whatever the model gave it
      tok("O", "a", 5),
      tok("B-LOC", "Tras", 6),
      tok("O", "##tev", 7),
      tok("I-LOC", "##ere", 8),
      tok("B-MISC", "Italian", 9),
      tok("B-PER", "Marco", 10),
      tok("B-PER", "Ana", 11),
    ]),
  ).toEqual(["Giulia Neri", "Trastevere", "Marco", "Ana"]);
});

test("no model installed: no finder; too little free memory: nothing loads and the upload waits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ner-"));
  expect(nerFinder(dir)).toBeUndefined();
  mkdirSync(join(dir, NER_MODEL));
  writeFileSync(join(dir, NER_MODEL, "config.json"), "{}");
  const finder = nerFinder(dir, () => NER_MIN_FREE_BYTES - 1)!;
  expect(await finder(["Giulia Neri"])).toBeUndefined();
});
