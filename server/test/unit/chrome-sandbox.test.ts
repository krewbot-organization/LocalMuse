// Chrome's sandbox is kept wherever it can work, and turned off only where it can't (#23 review): decided by
// the machine, not by whether a Mac runs the server.
import { describe, expect, test } from "bun:test";
import { chromeSandboxWorks } from "../../src/browser/chrome.ts";

describe("Chrome's sandbox", () => {
  test("is on off Linux, without checking anything", () => {
    expect(chromeSandboxWorks({ platform: "darwin", root: false, probe: () => false })).toBe(true);
  });
  test("on Linux, follows whether a user namespace can be made (a bare machine yes, Docker no)", () => {
    expect(chromeSandboxWorks({ platform: "linux", root: false, probe: () => true })).toBe(true);
    expect(chromeSandboxWorks({ platform: "linux", root: false, probe: () => false })).toBe(false);
  });
  test("is off for root, which Chrome refuses to sandbox", () => {
    expect(chromeSandboxWorks({ platform: "linux", root: true, probe: () => true })).toBe(false);
  });
  test("the real check answers on this machine", () => {
    expect(typeof chromeSandboxWorks()).toBe("boolean");
  });
});
