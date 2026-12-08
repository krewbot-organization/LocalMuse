// What a reply made (the `made` card, 2026-12-07): the Spaces it created or changed and the documents and images it
// saved in the workspace, as Muse shows what it makes as cards in the chat. Taken before the turn and compared after
// it, so a file a script wrote (a deck, a PDF) counts as much as one the Write tool did.
import type { LibraryItem, Space } from "../protocol/models.ts";
import type { CardPart } from "./cards.ts";

export type MadeItem = NonNullable<CardPart["made"]>[number];

/** At most this many cards after one reply: Spaces first, then the newest files. */
export const MAX_MADE = 8;

/**
 * What reads as something made: documents, slides, sheets and pictures, not scripts or data. Not loose HTML either: a
 * page the user keeps is a Space, and an .html file is mostly a step on the way to a PDF.
 */
const SHOWN = new Set([
  "pdf",
  "doc",
  "docx",
  "rtf",
  "pages",
  "odt",
  "md",
  "txt",
  "ppt",
  "pptx",
  "key",
  "odp",
  "xls",
  "xlsx",
  "csv",
  "numbers",
  "ods",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "heic",
  "svg",
]);

export function shownFile(name: string): boolean {
  const dot = name.lastIndexOf(".");
  return dot > 0 && SHOWN.has(name.slice(dot + 1).toLowerCase());
}

export interface MadeSources {
  spaces(): Space[];
  files(): LibraryItem[];
}

/** Notes what exists now; the function it returns says what's new or changed since. */
export function watchMade(src: MadeSources): () => MadeItem[] {
  const spacesBefore = new Map(safe(src.spaces).map((s) => [s.name, s.pageUpdatedAt]));
  const filesBefore = new Map(
    safe(src.files)
      .filter((f) => f.source === "workspace")
      .map((f) => [f.id, f.modifiedAt]),
  );
  return () => {
    const spaces: MadeItem[] = safe(src.spaces)
      .filter((s) => spacesBefore.get(s.name) !== s.pageUpdatedAt)
      .sort((a, b) => a.pageUpdatedAt - b.pageUpdatedAt)
      .map((s) => ({ kind: "space", title: s.title, space: s.name, created: !spacesBefore.has(s.name) }));
    const files: MadeItem[] = safe(src.files)
      .filter((f) => f.source === "workspace" && shownFile(f.name) && filesBefore.get(f.id) !== f.modifiedAt)
      .sort((a, b) => a.modifiedAt - b.modifiedAt)
      .slice(-MAX_MADE)
      .map((f) => ({ kind: "file", title: f.name, libraryId: f.id, mime: f.mime, created: !filesBefore.has(f.id) }));
    return [...spaces, ...files].slice(0, MAX_MADE);
  };
}

function safe<T>(list: () => T[]): T[] {
  try {
    return list();
  } catch {
    return [];
  }
}
