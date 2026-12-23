import { kvGet, kvSet, type Db } from "../../db/database.ts";

/** The notes KrewBot made, per person whose Mac they're on: it edits those without a card (owner, 2026-12-22). */
export interface OwnNotes {
  add(asker: string, id: string): void;
  has(asker: string, id: string): boolean;
}

/** At most this many per person: the oldest go first (an edit of one of those asks again). */
const KEPT = 500;

export function ownNotes(db: Db): OwnNotes {
  const key = (asker: string) => `own-notes:${asker}`;
  const list = (asker: string): string[] => {
    try {
      const v = JSON.parse(kvGet(db, key(asker)) ?? "[]") as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  return {
    add: (asker, id) => kvSet(db, key(asker), JSON.stringify([...list(asker).filter((x) => x !== id), id].slice(-KEPT))),
    has: (asker, id) => list(asker).includes(id),
  };
}
