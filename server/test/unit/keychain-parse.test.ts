import { describe, expect, test } from "bun:test";
import { parsePasswordLine } from "../../src/secrets/secret-store.ts";

describe("parsePasswordLine", () => {
  test("plain text", () => {
    expect(parsePasswordLine('keychain: "x"\npassword: "plain-token"\n')).toBe("plain-token");
  });
  test("hex form, used for quotes and non-ASCII (a JSON key)", () => {
    const v = '{"d":"a\\\\b","n":"é"}';
    const hex = Buffer.from(v).toString("hex").toUpperCase();
    expect(parsePasswordLine(`password: 0x${hex}  "…"\n`)).toBe(v);
  });
  test("a value that only looks like hex stays as written", () => {
    expect(parsePasswordLine('password: "deadbeef"\n')).toBe("deadbeef");
  });
  test("no password line", () => {
    expect(parsePasswordLine("nothing here")).toBeUndefined();
  });
});
