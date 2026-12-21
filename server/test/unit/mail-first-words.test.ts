// A search's first words of a mail, decoded from the start of its text part (imap-mail.ts).
import { expect, test } from "bun:test";
import type { MessageStructureObject } from "imapflow";
import { firstText } from "../../src/mail/imap-mail.ts";

const part = (type: string, encoding?: string, charset?: string, id?: string) =>
  ({ type, ...(id ? { part: id } : {}), encoding, parameters: charset ? { charset } : {} }) as MessageStructureObject;
const read = (bodyStructure: MessageStructureObject, raw: string | Buffer, key = "1") =>
  firstText({ bodyStructure, bodyParts: new Map([[key, typeof raw === "string" ? Buffer.from(raw) : raw]]) });

test("base64 and quoted-printable, also cut off in the middle", () => {
  const text = "Grüße, die Quitten sind reif. ".repeat(20);
  const b64 = Buffer.from(text).toString("base64").replace(/.{76}/g, "$&\r\n");
  expect(read(part("text/plain", "BASE64", "utf-8"), b64)).toBe(text);
  for (const cut of [101, 102, 103])
    expect(read(part("text/plain", "base64", "utf-8"), b64.slice(0, cut))).toStartWith("Grüße, die Quitten sind reif. ");
  const qp = (raw: string) => read(part("text/plain", "quoted-printable", "utf-8"), raw);
  expect(qp("Gr=C3=BC=C3=9Fe, die lange =\r\nZeile =3D eins")).toBe("Grüße, die lange Zeile = eins");
  expect([qp("Quitten="), qp("Quitten=3")]).toEqual(["Quitten", "Quitten"]);
});

test("charsets; an unknown one is read as UTF-8", () => {
  expect(read(part("text/plain", "8bit", "iso-8859-1"), Buffer.from("größer", "latin1"))).toBe("größer");
  expect(read(part("text/plain", "8bit", "windows-1255"), Buffer.from([0xf9, 0xec, 0xe5, 0xed]))).toBe("שלום");
  expect(read(part("text/plain", "8bit", "x-nobody-knows"), "größer")).toBe("größer");
});

test("HTML without its tags; text beside a file; text elsewhere is left for a second look; only a file has none", () => {
  expect(read(part("text/html", "7bit", "utf-8"), "<p>quince &amp; pears</p>")!.trim()).toBe("quince & pears");
  const file = { ...part("application/pdf", "base64", undefined, "2"), disposition: "attachment" };
  const mixed = (at: string) =>
    ({ type: "multipart/mixed", childNodes: [part("text/plain", "7bit", "utf-8", at), file] }) as MessageStructureObject;
  expect(read(mixed("1.1"), "Hello", "1.1")).toBe("Hello");
  expect(read(mixed("1.1.1"), "Hello", "1.1")).toBeUndefined();
  expect(read(file, "JVBERi0=")).toBe("");
});
