// A connector whose tool has an output schema the SDK can't compile still lists its tools (PayPal's MCP, 2026-11-26).
import { expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { lenientSchemas } from "../../src/connectors/connectors.ts";

// `\-` outside a character class is invalid in Unicode mode, which the SDK's Ajv uses.
const bad = { type: "object", properties: { id: { type: "string", pattern: "^INV2\\-[A-Z0-9]+$" } } } as const;

test("the SDK's own validator throws on it, which failed the whole connector", () => {
  expect(() => new AjvJsonSchemaValidator().getValidator(bad)).toThrow("Invalid regular expression");
});

test("KrewBot's leaves that tool's results unchecked", () => {
  expect(lenientSchemas.getValidator(bad)({ id: "INV2-ABC" })).toEqual({ valid: true, data: { id: "INV2-ABC" }, errorMessage: undefined });
});

test("a schema that compiles is still checked", () => {
  const check = lenientSchemas.getValidator({ type: "object", properties: { n: { type: "number" } }, required: ["n"] });
  expect(check({ n: 1 }).valid).toBe(true);
  expect(check({}).valid).toBe(false);
});
