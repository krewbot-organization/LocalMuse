// For the local-models-manifest and upload-local-models workflows (docs/releasing.md, "Local models"):
//   bun scripts/local-models-manifest.ts check <local-models.json>    every entry, tier and recommended pick read (each
//                                                                     naming a listed model), none left out, no
//                                                                     channel or serial (CI stamps those); prints
//                                                                     "file sha256 sizeBytes" per file (a split
//                                                                     model's parts each on a line)
//   bun scripts/local-models-manifest.ts verify <manifest.json> <sig> signed by a key the app trusts
//   bun scripts/local-models-manifest.ts unchanged <local-models.json> <published.json>...
//                                                                     no listed id has another file or SHA-256 than a
//                                                                     published (signature-checked) manifest gives it
//   bun scripts/local-models-manifest.ts files <manifest.json>        "file sha256 sizeBytes" per file
//   bun scripts/local-models-manifest.ts stamp <in.json> <out.json> <channel> [<channel's published manifest.json>]
//                                                                     the same list for `channel`, with a serial above
//                                                                     the published one's; from dev's when promoting
//   bun scripts/local-models-manifest.ts sources <local-models.json>  the upload matrix: [{file, url, sha256, size}]
import { readFileSync, writeFileSync } from "node:fs";
import { CHANNELS, parseManifest, verifyManifest } from "../src/runtime/local/manifest.ts";

type Raw = { models?: Array<Record<string, unknown>>; tiers?: unknown[]; recommended?: unknown[]; channel?: unknown; serial?: unknown };
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Raw;
const fail = (why: string): never => {
  console.error(why);
  process.exit(1);
};
const models = (raw: Raw) => (Array.isArray(raw.models) ? raw.models : []);
/** A model entry's files, its parts after it: each with its own SHA-256, size and source. */
const filesOf = (m: Record<string, unknown>) => [m, ...(Array.isArray(m.parts) ? (m.parts as Array<Record<string, unknown>>) : [])];

const [command, ...args] = process.argv.slice(2);
if (command === "check" && args[0]) {
  const file = args[0];
  const raw = json(file);
  const { list, problems, skipped } = parseManifest(raw, "dev");
  if (list && list.models.length !== raw.models?.length) problems.push(`only ${list.models.length} of ${raw.models?.length} models read`);
  if (list && list.tiers.length !== raw.tiers?.length) problems.push(`only ${list.tiers.length} of ${raw.tiers?.length} tiers read`);
  // Recommended's picks name only listed models (each a model this list has, for every app that reads the section).
  if (list && (list.recommended?.length ?? 0) !== (raw.recommended?.length ?? 0))
    problems.push(`only ${list.recommended?.length ?? 0} of ${raw.recommended?.length} recommended picks read`);
  if (raw.channel !== undefined || raw.serial !== undefined) problems.push("channel and serial are stamped by CI: not in the repo's file");
  if (!list || problems.length || skipped.length)
    fail(`${file} isn't a manifest every app can read:\n${[...problems, ...skipped.map((id) => `${id}: skipped`)].join("\n")}`);
  for (const m of list!.models) for (const f of [m, ...(m.parts ?? [])]) console.log(`${f.file} ${f.sha256} ${f.sizeBytes}`);
} else if (command === "verify" && args[0] && args[1]) {
  if (!verifyManifest(readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8")))
    fail(`${args[1]} isn't a signature of ${args[0]} by a key the app trusts (MANIFEST_PUBLIC_KEYS).`);
  console.log("Signed by a key the app trusts.");
} else if (command === "unchanged" && args[0]) {
  // A Mac that has a model keeps its file: new weights under an old id would be a download nobody chose.
  const problems: string[] = [];
  for (const published of args.slice(1))
    for (const old of models(json(published)))
      for (const m of models(json(args[0])))
        if (
          m.id === old.id &&
          JSON.stringify(filesOf(m).map((f) => [f.file, f.sha256])) !== JSON.stringify(filesOf(old).map((f) => [f.file, f.sha256]))
        )
          problems.push(`${String(m.id)}: ${published} has ${String(old.file)} (${String(old.sha256)}); new weights need a new id`);
  if (problems.length) fail(problems.join("\n"));
  console.log("No published model's file changed.");
} else if (command === "files" && args[0]) {
  for (const m of models(json(args[0])))
    for (const f of filesOf(m)) console.log(`${String(f.file)} ${String(f.sha256)} ${String(f.sizeBytes)}`);
} else if (command === "stamp" && args[0] && args[1] && args[2]) {
  const [input, output, channel, current] = args;
  if (!(CHANNELS as readonly string[]).includes(channel!)) fail(`The channel is dev, beta or prod, not ${channel}.`);
  const raw = json(input!);
  // Promoting: only what dev has, for another channel.
  if (raw.channel !== undefined && (raw.channel !== "dev" || channel === "dev"))
    fail(`${input} is ${String(raw.channel)}'s: only dev's is promoted.`);
  if (raw.channel === undefined && channel !== "dev") fail("Only dev's published manifest is promoted, not the repo's file.");
  const floor = current ? Number(json(current).serial ?? 0) : 0;
  const serial = Math.max(Math.floor(Date.now() / 1000), (Number.isSafeInteger(floor) ? floor : 0) + 1);
  const { channel: _c, serial: _s, ...rest } = raw;
  writeFileSync(output!, JSON.stringify({ ...rest, channel, serial }, null, 2) + "\n");
  console.log(`Stamped for ${channel}, serial ${serial}.`);
} else if (command === "sources" && args[0]) {
  const list = models(json(args[0]))
    .flatMap(filesOf)
    .map((f) => ({ file: f.file, url: f.source, sha256: f.sha256, size: f.sizeBytes }));
  const missing = list.filter((m) => typeof m.url !== "string" || !m.url.startsWith("https://")).map((m) => m.file);
  if (missing.length) fail(`No https source for: ${missing.join(", ")}`);
  console.log(JSON.stringify(list));
} else {
  console.error(
    "usage: local-models-manifest.ts check <json> | verify <json> <sig> | unchanged <json> <published>... | files <json> | stamp <in> <out> <channel> [<published>] | sources <json>",
  );
  process.exit(2);
}
