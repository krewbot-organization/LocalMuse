// The compiled server's entry (scripts/compile.ts): a helper process of the server's starts here without loading the
// whole server first. Anything else is main.ts. No static import here, ever: it would load before the check.
if (process.argv[2] === "render-logo") {
  await (await import("./apps/render-logo.ts")).renderLogoFromStdin(process.argv.slice(3));
  process.exit(0);
}
if (process.argv[2] === "read-file") {
  await (await import("./files/read-file.ts")).readFileFromStdin(process.argv.slice(3));
  process.exit(0);
}
await import("./main.ts");
export {};
