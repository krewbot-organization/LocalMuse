// Compiles the server to one binary (bun build --compile). node-datachannel's and resvg's loaders pick their
// native addon's platform package by name at runtime, which the bundler can't follow, so each is replaced:
// - for this machine (no target): a static import of its .node file, embedded in the binary;
// - for the Mac app (a target, bundle-server.sh): loaded from next to the binary (KrewBot.app's
//   Contents/Resources/server), where it is signed with the app's team. An embedded addon is written to TMPDIR
//   and loaded from there (audit #28), which only works with library validation off.
// Usage: bun scripts/compile.ts <outfile> [<target, e.g. bun-darwin-x64>]

/** The .node files the Mac app ships next to krewbot-server (bundle-server.sh copies them there). */
export const BESIDE = { datachannel: "node_datachannel.node", resvg: "resvgjs.node" } as const;

/** A module that loads `file` from the folder of the running binary: never an embedded copy. */
export function besideBinary(file: string, esm: boolean): string {
  const path = `join(dirname(process.execPath), ${JSON.stringify(file)})`;
  return esm
    ? `import { dirname, join } from "node:path"; const m = { exports: {} }; process.dlopen(m, ${path}); export default m.exports;`
    : `const { dirname, join } = require("node:path"); const m = { exports: {} }; process.dlopen(m, ${path}); module.exports = m.exports;`;
}

if (import.meta.main) await compile();

async function compile() {
  const [outfile, target] = process.argv.slice(2);
  if (!outfile) throw new Error("usage: bun scripts/compile.ts <outfile> [<target>]");
  const libc = process.platform === "linux" ? (process.env.LIBC ?? "gnu") : undefined;
  const suffix = `${process.platform}-${process.arch}${libc ? `-${libc}` : ""}`;
  const addon = `@node-datachannel/${suffix}/node_datachannel.node`;
  // resvg (app logos, render-logo.ts) loads its addon the same way: by a platform switch the bundler can't follow.
  const resvg = `@resvg/resvg-js-${suffix}/resvgjs.${suffix}.node`;
  const r = await Bun.build({
    entrypoints: [`${import.meta.dir}/../src/compiled.ts`],
    compile: target ? { outfile, target: target as Bun.Build.CompileTarget } : { outfile },
    minify: true,
    // In pieces that load when needed: a helper process (src/compiled.ts) starts in a fraction of the time.
    splitting: true,
    format: "esm",
    // The version (src/core/version.ts): bundle-server.sh passes the app's, so the server says what the app does.
    define: { "process.env.KREWBOT_VERSION": JSON.stringify(process.env.KREWBOT_VERSION ?? "") },
    plugins: [
      {
        name: "datachannel-addon",
        setup(b) {
          b.onLoad({ filter: /node-datachannel[\\/]dist[\\/]esm[\\/]lib[\\/]node-datachannel\.mjs$/ }, () => ({
            contents: target ? besideBinary(BESIDE.datachannel, true) : `import addon from ${JSON.stringify(addon)}; export default addon;`,
            loader: "js",
          }));
        },
      },
      {
        name: "resvg-addon",
        setup(b) {
          b.onLoad({ filter: /@resvg[\\/]resvg-js[\\/]js-binding\.js$/ }, () => ({
            contents: target ? besideBinary(BESIDE.resvg, false) : `module.exports = require(${JSON.stringify(resvg)});`,
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!r.success) {
    for (const l of r.logs) console.error(l);
    process.exit(1);
  }
}
