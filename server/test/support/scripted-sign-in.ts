import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOKEN = `sk-ant-oat01-${"b".repeat(90)}`;

/** `claude setup-token` as it runs: shows the link, waits for the code, prints the token. */
export function fakeClaude(): string {
  const dir = mkdtempSync(join(tmpdir(), "lm-fake-claude-"));
  const f = join(dir, "claude");
  writeFileSync(
    f,
    `#!/bin/sh
[ "$1" = "setup-token" ] || exit 0
printf 'Browser didn'"'"'t open? Use the url below\\r\\nhttps://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y\\r\\n'
printf 'Paste code here if prompted > '
# Raw mode, as Claude Code's input (Ink): several characters at once are a paste; only an Enter alone sends.
stty raw -echo
code=""
enter=$(printf '\\r')
while :; do
  chunk=$(dd bs=4096 count=1 2>/dev/null)
  [ "$chunk" = "$enter" ] && break
  code="$code$chunk"
done
stty sane
[ "$code" = "abc#123" ] || { echo "wrong code: $code"; exit 1; }
printf '\\r\\n${TOKEN}\\r\\n'
sleep 5
`,
  );
  chmodSync(f, 0o755);
  return f;
}
