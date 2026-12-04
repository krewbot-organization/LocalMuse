// A hosted server's first turn after a boot crashed (2026-12-04): "Cannot access 'friendNotes' before initialization".
// A worker the last run cut off is rerun while the server starts, and that turn asked for its notes before app.ts had
// made the map that holds the friends' ones (Friends on: off, that map isn't read).
import { test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAL_TOKEN, startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

test("a worker cut off by a restart is rerun by its chat's agent as the server starts", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-rerun-")));
  try {
    const first = await startTestServer({ onMac: false, home });
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      first.app.services.chats.createWorker(first.mainChatId, "Count");
    } finally {
      await first.stop();
    }
    const file = join(first.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), alpha: { friends: true } }, null, 2));
    const t = await startTestServer({ onMac: false, home });
    try {
      await until("the rerun turn", () => t.fake.mainRequests.some((r) => r.lastUser.includes('The worker "Count" was cut off')), 15_000);
    } finally {
      await t.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
