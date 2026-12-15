import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

/** A local precondition for changing a file or removing a whole skill.
 * Include the installation identity even when a replacement has identical bytes.
 * Walk directory metadata in stable order without following symbolic links. */
export function revision(path: string, text?: string): string {
  const hash = createHash("sha256");
  const visit = (entry: string) => {
    const s = lstatSync(entry, { bigint: true });
    hash.update(
      JSON.stringify([
        basename(entry),
        String(s.dev),
        String(s.ino),
        String(s.birthtimeNs),
        String(s.ctimeNs),
        String(s.mtimeNs),
        String(s.size),
      ]),
    );
    if (s.isDirectory()) for (const child of readdirSync(entry).sort()) visit(join(entry, child));
  };
  visit(path);
  if (text !== undefined) hash.update(text);
  return hash.digest("hex");
}
