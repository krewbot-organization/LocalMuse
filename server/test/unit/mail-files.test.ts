// The kept text of files (src/mail/mail-files.ts), and which parts of a mail are its files.
import { expect, test } from "bun:test";
import { FileTexts, filesOf, matchIn } from "../../src/mail/mail-files.ts";

test("text is kept for its time, up to a size, and goes with its account", async () => {
  const kept = new FileTexts(60, 10);
  kept.set("a 1", { text: "12345" });
  kept.set("a 2", { text: "12345" });
  kept.set("b 1", { text: "123" });
  expect(["a 1", "a 2", "b 1"].map((k) => !!kept.get(k))).toEqual([false, true, true]);
  kept.set("b 2", { problem: "slow" });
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
});

test("a match shows the text around it; every word must be in the file or its mail", async () => {
  const text = `${"x ".repeat(100)}the Boiler\ncosts 980 ${"y ".repeat(100)}`;
  const none = async () => "";
  expect(await matchIn(text, ["boiler costs"], "", none)).toContain("the Boiler costs 980");
  expect(await matchIn(text, ["boiler", "anselm"], "From Anselm", none)).toContain("Boiler");
  expect(await matchIn(text, ["boiler", "kiln"], "", async () => "about the kiln")).toContain("Boiler");
  expect(await matchIn(text, ["boiler", "kiln"], "", none)).toBeUndefined();
  expect(await matchIn(text, ["anselm"], "From Anselm", none)).toBeUndefined();
});
