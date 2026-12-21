// The kept text of files (src/mail/mail-files.ts), and which parts of a mail are its files.
import { expect, test } from "bun:test";
import { FileTexts, filesOf, matchIn } from "../../src/mail/mail-files.ts";

test("text is kept for its time, up to a size, and goes with its account", async () => {
  const kept = new FileTexts(60, 10);
  kept.set("a 1", { text: "12345" });
  kept.set("a 2", { text: "12345" });
  kept.set("b 1", { text: "123" });
  expect(["a 1", "a 2", "b 1"].map((k) => !!kept.get(k))).toEqual([false, true, true]);
  kept.set("b 2", { problem: "failed" });
  expect(kept.get("b 2")).toBeUndefined();
  kept.forget("a ");
  expect([!!kept.get("a 2"), !!kept.get("b 1")]).toEqual([false, true]);
  await Bun.sleep(90);
  expect(kept.get("b 1")).toBeUndefined();
});

test("a mail's files: a forwarded mail and what's in it, a mail that is only a PDF, one without a name", () => {
  const names = (n: object) => filesOf(n as never).map((f) => `${f.number} ${f.part} ${f.name}`);
  expect(names({ type: "application/pdf", size: 10 })).toEqual(["1 1 file without a name"]);
  const inner = {
    type: "multipart/mixed",
    part: "2",
    childNodes: [
      { type: "text/plain", part: "2.1" },
      { type: "text/csv", part: "2.2", parameters: { name: "a.csv" } },
    ],
  };
  const forwarded = { type: "message/rfc822", part: "2", childNodes: [inner] };
  expect(names({ type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "1" }, forwarded] })).toEqual([
    "1 2 forwarded email",
    "2 2.2 a.csv",
  ]);
  // All there is of the forwarded mail: its part is below that one's, not the forwarded mail itself.
  const single = { type: "message/rfc822", part: "2", childNodes: [{ type: "application/pdf", part: "2", parameters: { name: "b.pdf" } }] };
  expect(names({ type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "1" }, single] })[1]).toBe("2 2.1 b.pdf");
  const twice = { type: "message/rfc822", part: "2", childNodes: [{ ...single, part: "2" }] };
  expect(names({ type: "multipart/mixed", childNodes: [twice] })).toEqual([
    "1 2 forwarded email",
    "2 2.1 forwarded email",
    "3 2.1.1 b.pdf",
  ]);
});

test("a match shows the text around it; every word must be in the file or its mail", async () => {
  const text = `${"x ".repeat(100)}the Boiler\ncosts 980 ${"y ".repeat(100)}`;
  const none = async () => "";
  const match = async (words: string[], mail = "", body: () => Promise<string | undefined> = none, more = {}) => {
    const got = await matchIn({ name: "costs.txt", text, ...more }, words, mail, body);
    return typeof got === "object" ? got.line : got;
  };
  expect(await match(["boiler costs"])).toContain("the Boiler costs 980");
  expect(await match(["boiler", "anselm"], "From Anselm")).toContain("Boiler");
  expect(await match(["boiler", "kiln"], "", async () => "about the kiln")).toContain("Boiler");
  expect(await match(["boiler", "kiln"])).toBeUndefined();
  expect(await match(["anselm"], "From Anselm")).toBeUndefined();
  // A word of the file's name counts, and signs in a word are only signs.
  expect(await match(["boiler", "costs.txt"])).toContain("Boiler");
  expect(await match([".*"])).toBeUndefined();
  // Its mail's text didn't come: that isn't "no match".
  expect(await match(["boiler", "kiln"], "", async () => undefined)).toBe("unsure");
  // Letters that change length in small letters don't move the shown text away from the match.
  expect(await match(["boiler"], "", none, { text: "İ".repeat(400) + text })).toContain("Boiler");
});

test("a very long text is looked through in pieces, also where two meet, and the server goes on meanwhile", async () => {
  const text = `${"\uFDFA".repeat(99_997)}Quillhaven${"\uFDFA".repeat(900_000)}Zanzibar`;
  let [ticks, longest, before] = [0, 0, performance.now()];
  const timer = setInterval(() => {
    longest = Math.max(longest, performance.now() - before);
    [ticks, before] = [ticks + 1, performance.now()];
  }, 5);
  const got = await matchIn({ name: "a.txt", text }, ["quillhaven", "zanzibar"], "", async () => "");
  clearInterval(timer);
  expect(got).toEqual({ line: expect.stringContaining("Quillhaven") });
  expect(ticks).toBeGreaterThan(3);
  expect(longest).toBeLessThan(400);
});
