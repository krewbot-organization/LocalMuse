import { createHash } from "node:crypto";
import { kvGet, kvSet, type Db } from "../../db/database.ts";

/**
 * The notes KrewBot made, per person whose Mac they're on, each with a fingerprint of the text KrewBot last left in
 * it: KrewBot edits one without a card only while it still holds just that (owner, 2026-12-22). Anything the person
 * added or changed brings the card back.
 */
export interface OwnNotes {
  /** KrewBot made or edited this note, which now reads `text`. */
  keep(asker: string, id: string, text: string): void;
  /** One of KrewBot's notes, still as KrewBot left it. */
  unchanged(asker: string, id: string, text: string): boolean;
}

/** At most this many per person: the oldest go first (an edit of one of those asks again). */
const KEPT = 500;

const print = (text: string) => createHash("sha256").update(text).digest("hex");

export function ownNotes(db: Db): OwnNotes {
  const key = (asker: string) => `own-notes:${asker}`;
  const list = (asker: string): Array<[string, string]> => {
    try {
      const v = JSON.parse(kvGet(db, key(asker)) ?? "[]") as unknown;
      return Array.isArray(v)
        ? v.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string")
        : [];
    } catch {
      return [];
    }
  };
  return {
    keep: (asker, id, text) =>
      kvSet(db, key(asker), JSON.stringify([...list(asker).filter(([x]) => x !== id), [id, print(text)]].slice(-KEPT))),
    unchanged: (asker, id, text) => list(asker).some(([x, p]) => x === id && p === print(text)),
  };
}
