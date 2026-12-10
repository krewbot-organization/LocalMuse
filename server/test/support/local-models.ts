// The tests' model list (fixtures/local-models.json), as the app reads a published one.
import { VERSION } from "../../src/core/version.ts";
import { parseManifest } from "../../src/runtime/local/manifest.ts";
import list from "../fixtures/local-models.json";

export { list as LIST_JSON };
export const LIST = parseManifest(list, VERSION).list!;
