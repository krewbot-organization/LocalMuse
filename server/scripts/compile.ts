// Compiles the server to one binary (bun build --compile) with node-datachannel's native addon embedded.
// Its loader picks the platform package by name at runtime, which the bundler can't follow, so that one
// module is replaced with a static import of one .node file: this machine's by default, or the one given
// for a cross-compile target (bundle-server.sh builds both Mac chips this way).
// Usage: bun scripts/compile.ts <outfile> [<target, e.g. bun-darwin-x64> <path to node_datachannel.node> <path to resvgjs.*.node>]
const [outfile, target, addonPath, resvgPath] = process.argv.slice(2);
if (!outfile || (target && (!addonPath || !resvgPath))) {
  throw new Error("usage: bun scripts/compile.ts <outfile> [<target> <path to node_datachannel.node> <path to resvgjs.<platform>.node>]");
}
const libc = process.platform === "linux" ? (process.env.LIBC ?? "gnu") : undefined;
const suffix = `${process.platform}-${process.arch}${libc ? `-${libc}` : ""}`;
const addon = addonPath ?? `@node-datachannel/${suffix}/node_datachannel.node`;
// resvg (app logos, render-logo.ts) loads its addon the same way: by a platform switch the bundler can't follow.
const resvg = resvgPath ?? `@resvg/resvg-js-${suffix}/resvgjs.${suffix}.node`;
const r = await Bun.build({
  entrypoints: [`${import.meta.dir}/../src/main.ts`],
  compile: target ? { outfile, target: target as Bun.Build.CompileTarget } : { outfile },
  minify: true,
  // The version (src/core/version.ts): bundle-server.sh passes the app's, so the server says what the app does.
  define: { "process.env.KREWBOT_VERSION": JSON.stringify(process.env.KREWBOT_VERSION ?? "") },
  plugins: [
    {
      name: "datachannel-addon",
      setup(b) {
        b.onLoad({ filter: /node-datachannel[\\/]dist[\\/]esm[\\/]lib[\\/]node-datachannel\.mjs$/ }, () => ({
          contents: `import addon from ${JSON.stringify(addon)}; export default addon;`,
          loader: "js",
        }));
      },
    },
    {
      name: "resvg-addon",
      setup(b) {
        b.onLoad({ filter: /@resvg[\\/]resvg-js[\\/]js-binding\.js$/ }, () => ({
          contents: `module.exports = require(${JSON.stringify(resvg)});`,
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
