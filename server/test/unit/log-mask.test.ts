// The printed log is masked (design §21, settings.json `logs.mask`): secrets and personal data with a shape never
// reach stdout, where a hosted assistant's provider keeps it; ordinary log text is left alone.
import { afterEach, expect, spyOn, test } from "bun:test";
import { logger, setPrintMask } from "../../src/core/log.ts";
import { maskSecrets } from "../../src/telemetry/mask.ts";

afterEach(() => setPrintMask((t) => maskSecrets(t)));

test("emails, phone numbers and IBANs are masked; times, ids, ports and versions aren't", () => {
  const masked = maskSecrets(
    [
      "mail to ana.rossi+work@example.co.uk failed",
      "call +39 333 123 4567, +1 (415) 555-0132, (212) 555-0199 or 646.555.0123",
      "IBAN IT60 X054 2811 1010 0000 0123 456 and DE89370400440532013000",
      "2026-12-05T18:47:41.123Z WARN [relay] linked on :8443 after 1500 ms, v1.2.2, trace 4bf92f3577b34da6a3ce929d0e0e4736 R-4BF92F35",
      "card 4111 1111 1111 1111",
    ].join("\n"),
  );
  expect(masked).toContain("mail to [EMAIL] failed");
  expect(masked).toContain("call [PHONE], [PHONE], [PHONE] or [PHONE]");
  expect(masked).toContain("IBAN [IBAN] and [IBAN]");
  expect(masked).toContain(
    "2026-12-05T18:47:41.123Z WARN [relay] linked on :8443 after 1500 ms, v1.2.2, trace 4bf92f3577b34da6a3ce929d0e0e4736 R-4BF92F35",
  );
  expect(masked).toContain("card [CARD]");
});

test("the printed log is masked until logs.mask is turned off", () => {
  const out = spyOn(console, "error").mockImplementation(() => {});
  try {
    logger("test").error("send to bob@example.com failed", { token: "Bearer abcdefghijklmnopqrstuvwxyz" });
    expect(String(out.mock.calls.at(-1)?.[0])).toContain("send to [EMAIL] failed");
    expect(String(out.mock.calls.at(-1)?.[0])).toContain("Bearer [TOKEN]");
    setPrintMask((t) => t); // what the app sets while logs.mask is false
    logger("test").error("send to bob@example.com failed");
    expect(String(out.mock.calls.at(-1)?.[0])).toContain("send to bob@example.com failed");
  } finally {
    out.mockRestore();
  }
});

test("a mask that fails (its app stopped, database closed) never fails the line: the default mask prints it", () => {
  const out = spyOn(console, "error").mockImplementation(() => {});
  try {
    setPrintMask(() => {
      throw new RangeError("Cannot use a closed database");
    });
    logger("test").error("send to bob@example.com failed");
    expect(String(out.mock.calls.at(-1)?.[0])).toContain("send to [EMAIL] failed");
  } finally {
    out.mockRestore();
  }
});

test("an app's mask is undone when it stops, but not one set after it", () => {
  const out = spyOn(console, "error").mockImplementation(() => {});
  try {
    const unset = setPrintMask((t) => t);
    unset();
    logger("test").error("bob@example.com");
    expect(String(out.mock.calls.at(-1)?.[0])).toContain("[EMAIL]");
    const unsetFirst = setPrintMask((t) => t);
    setPrintMask((t) => `second ${t}`);
    unsetFirst();
    logger("test").error("x");
    expect(String(out.mock.calls.at(-1)?.[0])).toStartWith("second ");
  } finally {
    out.mockRestore();
  }
});

test("dates and counts side by side aren't a card number; a card in its usual groups still is", async () => {
  const { maskSecrets } = await import("../../src/telemetry/mask.ts");
  for (const text of ["Lisbon, Portugal 2027-03-04 2027-03-07 2", "2027-03-04 2027-03-07 2 1", "orders 2027 01 22 2027 01 24"])
    expect(maskSecrets(text)).toBe(text);
  for (const card of ["4111111111111111", "4111 1111 1111 1111", "4111-1111-1111-1111", "3782 822463 10005", "6011000990139424"])
    expect(maskSecrets(`card ${card}`)).toBe("card [CARD]");
});

test("a card in other groupings is still masked", async () => {
  const { maskSecrets } = await import("../../src/telemetry/mask.ts");
  for (const card of ["4111 1111-1111 1111", "41111111 11111111", "4222 2222 22222", "411111 1111111111", "4111-111111-11111-1"])
    expect(maskSecrets(`card ${card}`)).toBe("card [CARD]");
});
