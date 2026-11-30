// The protocol is the only thing the server and the apps share (design §3). It must stand on its own: no
// server code in it, so changing the server can't silently change the wire. The TS client (CLI and tests)
// is held to the same rule the Swift apps are: it only knows the protocol.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const src = join(import.meta.dir, "../../src");

function importsOf(dir: string): Array<{ file: string; spec: string }> {
  return readdirSync(join(src, dir))
    .filter((f) => f.endsWith(".ts"))
    .flatMap((file) =>
      [
        ...readFileSync(join(src, dir, file), "utf8").matchAll(
          /(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g,
        ),
      ].map((m) => ({ file: `${dir}/${file}`, spec: (m[1] ?? m[2])! })),
    );
}

describe("module boundaries", () => {
  test("the protocol imports only TypeBox and itself", () => {
    const outside = importsOf("protocol").filter(({ spec }) => !spec.startsWith("./") && !spec.startsWith("@sinclair/typebox"));
    expect(outside).toEqual([]);
  });

  test("the client imports only the protocol, TypeBox and Node built-ins", () => {
    const outside = importsOf("client").filter(
      ({ spec }) =>
        !spec.startsWith("../protocol/") && !spec.startsWith("./") && !spec.startsWith("@sinclair/typebox") && !spec.startsWith("node:"),
    );
    expect(outside).toEqual([]);
  });
});
