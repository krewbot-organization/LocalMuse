// One NER run in its own process (design §21, "Redaction"; started by ner.ts): the texts as JSON on stdin, the
// names they hold as JSON on stdout.
import { run } from "./ner.ts";

const texts = (await Bun.stdin.json()) as string[];
process.stdout.write(JSON.stringify(await run(process.argv[2]!, texts)));
