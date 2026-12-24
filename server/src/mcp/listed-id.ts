import { z } from "zod";

/**
 * An id as our tools list it, "Name [id]": a model often passes it back with the brackets. One surrounding pair (and
 * spaces) is taken off before anything checks or uses it, so a card, its Always and the call all see the plain id.
 * Nothing looser: no other repair, no guessing.
 */
export function unbracket(v: string): string {
  const m = /^\s*\[([^[\]]*)\]\s*$/.exec(v);
  return (m ? m[1]! : v).trim();
}

/** A string argument that takes an id our tools show in brackets. */
export const listedId = () => z.string().overwrite(unbracket);
