// For the local-models-manifest workflow (docs/releasing.md, "Local models"):
//   bun scripts/local-models-manifest.ts check <manifest.json>        every entry and tier read, none left out; prints
//                                                                     "file sha256 sizeBytes" per model
//   bun scripts/local-models-manifest.ts verify <manifest.json> <sig> signed by the key the app trusts
import { readFileSync } from "node:fs";
import { parseManifest, verifyManifest } from "../src/runtime/local/manifest.ts";

const [command, file, sig] = process.argv.slice(2);
if (command === "check" && file) {
  const raw = JSON.parse(readFileSync(file, "utf8")) as { models?: unknown[]; tiers?: unknown[] };
  const { list, problems, skipped } = parseManifest(raw, "dev");
  if (list && list.models.length !== raw.models?.length) problems.push(`only ${list.models.length} of ${raw.models?.length} models read`);
  if (list && list.tiers.length !== raw.tiers?.length) problems.push(`only ${list.tiers.length} of ${raw.tiers?.length} tiers read`);
  if (!list || problems.length || skipped.length) {
    console.error(`${file} isn't a manifest every app can read:\n${[...problems, ...skipped.map((id) => `${id}: skipped`)].join("\n")}`);
    process.exit(1);
  }
  for (const m of list.models) console.log(`${m.file} ${m.sha256} ${m.sizeBytes}`);
} else if (command === "verify" && file && sig) {
  if (!verifyManifest(readFileSync(file, "utf8"), readFileSync(sig, "utf8"))) {
    console.error(`${sig} isn't a signature of ${file} by the key the app trusts (MANIFEST_PUBLIC_KEY).`);
    process.exit(1);
  }
  console.log("Signed by the key the app trusts.");
} else {
  console.error("usage: local-models-manifest.ts check <manifest.json> | verify <manifest.json> <sig>");
  process.exit(2);
}
