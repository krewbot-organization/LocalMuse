import { describe, expect, test } from "bun:test";
import { MAX_MADE, shownFile, watchMade } from "../../src/chats/made.ts";
import type { LibraryItem, Space } from "../../src/protocol/models.ts";

const space = (name: string, pageUpdatedAt: number, title = name): Space =>
  ({ name, title, pinned: false, updatedAt: pageUpdatedAt, pageUpdatedAt, size: 1 }) as Space;
const file = (path: string, modifiedAt: number, source: LibraryItem["source"] = "workspace"): LibraryItem => ({
  id: source === "workspace" ? `ws:${path}` : `att:${path}`,
  source,
  name: path.split("/").pop()!,
  path,
  mime: "application/octet-stream",
  size: 1,
  kind: "file",
  modifiedAt,
});

describe("what a reply made (the made card)", () => {
  test("lists new and changed Spaces first, then new and changed documents", () => {
    let spaces = [space("dash", 1), space("old", 1)];
    let files = [file("notes.md", 1), file("old.pdf", 1)];
    const since = watchMade({ spaces: () => spaces, files: () => files });
    spaces = [space("dash", 5, "Dash"), space("old", 1), space("reading-tracker", 6, "Reading tracker")];
    files = [file("notes.md", 1), file("old.pdf", 7), file("trip/packing.pdf", 8)];
    expect(since()).toEqual([
      { kind: "space", title: "Dash", space: "dash", created: false },
      { kind: "space", title: "Reading tracker", space: "reading-tracker", created: true },
      { kind: "file", title: "old.pdf", libraryId: "ws:old.pdf", mime: "application/octet-stream", created: false },
      { kind: "file", title: "packing.pdf", libraryId: "ws:trip/packing.pdf", mime: "application/octet-stream", created: true },
    ]);
  });

  test("nothing changed: nothing", () => {
    const spaces = [space("a", 1)];
    const files = [file("a.pdf", 1)];
    expect(watchMade({ spaces: () => spaces, files: () => files })()).toEqual([]);
  });

  test("leaves out scripts, data and the user's attachments", () => {
    let files: LibraryItem[] = [];
    const since = watchMade({ spaces: () => [], files: () => files });
    files = [file("build.py", 2), file("data.json", 2), file("photo.jpg", 2, "attachment"), file("deck.pptx", 2)];
    expect(since().map((m) => m.title)).toEqual(["deck.pptx"]);
  });

  test("keeps to a few cards", () => {
    let files: LibraryItem[] = [];
    const since = watchMade({ spaces: () => [], files: () => files });
    files = Array.from({ length: 20 }, (_, i) => file(`p${i}.png`, i + 1));
    const made = since();
    expect(made).toHaveLength(MAX_MADE);
    expect(made.at(-1)?.title).toBe("p19.png");
  });

  test("a failing list doesn't stop the reply", () => {
    const since = watchMade({
      spaces: () => {
        throw new Error("gone");
      },
      files: () => [],
    });
    expect(since()).toEqual([]);
  });

  test("what counts as made", () => {
    for (const n of ["a.pdf", "b.PPTX", "c.docx", "d.xlsx", "e.png", "f.md"]) expect(shownFile(n)).toBe(true);
    for (const n of ["a.py", "b.json", "c.sh", "Makefile", ".hidden", "page.html"]) expect(shownFile(n)).toBe(false);
  });
});
