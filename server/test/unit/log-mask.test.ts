// The printed log is masked (design §21, settings.json `logs.mask`): secrets and personal data with a shape never
// reach stdout, where a hosted assistant's provider keeps it; ordinary log text is left alone.
import { afterEach, expect, spyOn, test } from "bun:test";
import { logger, setPrintMask } from "../../src/core/log.ts";
import { maskCodes, maskJson, maskSecrets } from "../../src/telemetry/mask.ts";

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

test("what's shared has no one-time or door codes and nothing a link carries after its address; other numbers stay", () => {
  for (const [text, masked] of [
    ["Your code is 604918", "Your code is [CODE]"],
    ["604918 is your verification code", "[CODE] is your verification code"],
    ["code 604 918, then", "code [CODE], then"],
    ["door code #4826", "door code #[CODE]"],
    ["The code for the front door is 4826.", "The code for the front door is [CODE]."],
    ["Bestätigungscode: 604918", "Bestätigungscode: [CODE]"],
    ["il codice è 604918", "il codice è [CODE]"],
    ["PIN 4826", "PIN [CODE]"],
    ["open https://a.example/visit?t=tok_9f now", "open https://a.example/visit?[…] now"],
    ["https://a.example/x#access_token=abc", "https://a.example/x?[…]"],
    ["a.example/visit?t=tok", "a.example/visit?[…]"],
  ] as const) {
    expect(maskJson<{ text: string }>({ text }, [], [], true)).toEqual({ text: masked });
    expect(maskCodes(masked)).toBe(masked);
  }
  for (const text of [
    "error code 500",
    "zip code 10115",
    "exit code 1",
    "code since 2026-12-29",
    "flight KL1642",
    "https://a.example/x",
    "ready? #4",
  ])
    expect(maskCodes(text)).toBe(text);
  // Logs and the check on search words go on as before.
  expect(maskSecrets("code 604918 https://a.example/?q=1")).toBe("code 604918 https://a.example/?q=1");
});

test("JSON written as text stays JSON, with its values masked", () => {
  const value = {
    note: 'He said "open https://a.example/?t=tok"\nYour code:\n604918',
    code: 500,
    list: ["https://a.example/#k=v", { pin: "PIN 4826" }],
  };
  expect(JSON.parse(maskCodes(JSON.stringify(value)))).toEqual({
    note: 'He said "open https://a.example/?[…]"\nYour code:\n[CODE]',
    code: 500,
    list: ["https://a.example/?[…]", { pin: "PIN [CODE]" }],
  });
  // JSON in JSON, as a tool's result in a report.
  expect(JSON.parse(JSON.parse(maskCodes(JSON.stringify(JSON.stringify(value)))) as string)).toMatchObject({ code: 500 });
  expect(maskCodes("[1] code 604918")).toBe("[1] code [CODE]");
});

test("long texts of any kind don't hold it up", () => {
  const start = performance.now();
  for (const text of [
    "code" + " ".repeat(200_000),
    "https://a.b/".repeat(16_000),
    "code " + "is ".repeat(60_000),
    "a.".repeat(100_000),
    "1234 is " + "a ".repeat(90_000),
  ])
    maskCodes(text);
  expect(performance.now() - start).toBeLessThan(5_000);
});
