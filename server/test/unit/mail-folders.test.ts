// Which folders a mail search covers (folder-walk.ts), from what the server lists.
import { expect, test } from "bun:test";
import type { ListResponse } from "imapflow";
import { mailFolders } from "../../src/mail/folder-walk.ts";

const box = (path: string, specialUse?: string, flags: string[] = []) =>
  ({
    path,
    name: path.split("/").at(-1),
    delimiter: "/",
    flags: new Set(flags),
    ...(specialUse ? { specialUse } : {}),
  }) as unknown as ListResponse;

test("a second Trash, Junk or Drafts folder without a flag is left out by its name, with what's inside it", () => {
  const list = [
    box("INBOX", "\\Inbox"),
    box("Trash", "\\Trash"),
    box("Deleted Messages"),
    box("Deleted Messages/2024"),
    box("Junk", "\\Junk"),
    box("Spam"),
    box("Drafts", "\\Drafts"),
    box("Entwürfe"),
    box("Junk drawer ideas"),
    box("Sent", "\\Sent"),
  ];
  expect(mailFolders(list)).toEqual({ paths: ["INBOX", "Sent", "Junk drawer ideas"], sent: "Sent" });
});

test("the person's own folder inside another is searched whatever its name; one right under INBOX is an app's", () => {
  const list = [box("INBOX"), box("INBOX/Trash"), box("Drafts", "\\Drafts"), box("Novel"), box("Novel/Drafts"), box("Novel/Drafts/Ch1")];
  expect(mailFolders(list).paths).toEqual(["INBOX", "Novel", "Novel/Drafts", "Novel/Drafts/Ch1"]);
});

test("no flags at all: by name; a folder that can't be opened is left out", () => {
  const list = [box("INBOX"), box("Papierkorb"), box("Work", undefined, ["\\NoSelect"]), box("Work/2026")];
  expect(mailFolders(list)).toEqual({ paths: ["INBOX", "Work/2026"] });
});

test("a folder the server lists as empty isn't opened; one it gives no count for is", () => {
  const counted = (path: string, messages: number) => ({ ...box(path), status: { path, messages } }) as unknown as ListResponse;
  expect(mailFolders([counted("INBOX", 3), counted("Old", 0), box("Work")]).paths).toEqual(["INBOX", "Work"]);
});
