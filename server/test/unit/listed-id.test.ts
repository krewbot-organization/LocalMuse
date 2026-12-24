// An id passed back as our tools list it, "Name [id]" (mcp/listed-id.ts): one pair of brackets and spaces come off.
import { expect, test } from "bun:test";
import { z } from "zod";
import { listedId, unbracket } from "../../src/mcp/listed-id.ts";

test("one surrounding pair of brackets and the spaces around come off; nothing else changes", () => {
  expect(unbracket("iMessage;+;chat123")).toBe("iMessage;+;chat123");
  expect(unbracket("[iMessage;+;chat123]")).toBe("iMessage;+;chat123");
  expect(unbracket("  [ iMessage;+;chat123 ]  ")).toBe("iMessage;+;chat123");
  expect(unbracket(" w-12 ")).toBe("w-12");
  // Not one plain pair: left as it came, so it's refused as an unknown id.
  for (const v of ["[[w-12]]", "[w-12", "w-12]", "Sconfi [w-12]", "[a] [b]"]) expect(unbracket(v)).toBe(v);
});

test("checks see the plain id, and the model's schema is a plain string", () => {
  const s = z.object({ id: listedId().min(1).max(5) });
  expect(s.parse({ id: "[w-12]" })).toEqual({ id: "w-12" });
  expect(s.safeParse({ id: "[]" }).success).toBe(false);
  expect(z.toJSONSchema(s).properties).toEqual({ id: { type: "string", minLength: 1, maxLength: 5 } });
});
