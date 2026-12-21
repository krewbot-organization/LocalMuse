// Renders one checked SVG logo (stdin) to a PNG (stdout), in a process of its own so the server can kill
// it on a deadline: the renderer is native code with no time limit. From source: `bun render-logo.ts
// <width|height> <px>`; in the compiled server (one binary, no script files): `krewbot-server render-logo
// <width|height> <px>`, which compiled.ts sends here.
import { Resvg } from "@resvg/resvg-js";

export async function renderLogoFromStdin(args: string[]): Promise<void> {
  const mode = args[0] === "height" ? "height" : "width";
  const px = Math.min(128, Math.max(1, Number(args[1]) || 128));
  const svg = await Bun.stdin.text();
  const png = new Resvg(svg, {
    fitTo: { mode, value: px },
    // Nothing from disk or the network: no fonts (logos have no text), no images, no resource folder.
    font: { loadSystemFonts: false, fontFiles: [], fontDirs: [] },
    logLevel: "off",
  })
    .render()
    .asPng();
  await Bun.write(Bun.stdout, png);
}

if (import.meta.main) await renderLogoFromStdin(process.argv.slice(2));
